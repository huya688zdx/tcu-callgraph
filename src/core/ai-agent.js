/**
 * 内置直连 OpenAI 兼容模型代理：
 * - 零新依赖，直接调用本地或远程 /v1/chat/completions（兼容 Ollama / vLLM / LM Studio / llama.cpp / 旧版中转）。
 * - 面向通用大模型（不绑定单一模型家族），提供精炼、语义明确的工具集与结构化证据注入。
 * - 自动兼容旧版 OpenAI 接口：支持标准 tool_calls、旧版 function_call，以及不传 tools / role:"tool" 的纯对话工具调用回退。
 */

import { isDeepStrictEqual } from 'node:util';
import { SUPPORTED_LANGS } from '../../web/lib/message-catalog.js';
import { aiTranslator } from './ai-messages.js';
import { evidenceForTool, sourceEvidence } from '../../web/lib/ai-source-evidence.js';
import { MAX_CODE_ATTACHMENT_CHARS, sanitizeCodeAttachments } from '../../web/lib/ai-code-attachments.js';
import { estimateTokens, historyMessageChars, historyMessageLimit, IMAGE_TOKENS, MESSAGE_TOKENS, tokenWeight } from '../../web/lib/ai-tokens.js';
import { renderToolOutput } from './ai-tool-view.js';
import { createCallCollector, createContentReader, extractThinkingAndText, flattenContent, hasProseAfterCall, mergeFunctionDelta,
  parsePromptToolCalls as parseTextCalls, providerMessage, readAnswer, readToolArguments, safeJsonParse, sanitizeSuggestions } from './ai-reply.js';
import { describeCall, toolOutcome } from './ai-tool-outcome.js';
export { estimateTokens, extractThinkingAndText, sanitizeSuggestions };

const VALID_TOOL_MODES = new Set(['auto', 'tools', 'prompt']);
const VALID_REASONING_EFFORTS = new Set(['default', 'off', 'low', 'medium', 'high']);
const MAX_AGENT_STEPS = 24;
const DEFAULT_TIMEOUT_MS = 180_000;
// 本地大模型写一段总结常需要几十秒，过短的超时只会让总结永远失败。
const SUMMARY_TIMEOUT_MS = 90_000;
const SUMMARY_TOKENS = 1024;
const FACT_CHARS = 600;
const SSE_TRAILER_TIMEOUT_MS = 1_000;
const MAX_SSE_FRAME_CHARS = 4 * 1024 * 1024;
const SSE_FRAME_SEPARATOR = /(?:\r\n|\r(?!\n)|\n){2}/;

export const DEFAULT_AI_CONFIG = {
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: '',
  apiKey: '',
  toolMode: 'auto',
  reasoningEffort: 'default',
  temperature: 0.2,
  maxTokens: 8192,
  contextWindow: 32768,
  subagentEnabled: true,
  subagentMaxConcurrency: 2,
  subagentMaxSteps: 6,
};

function validContextWindow(value) {
  return Number.isInteger(value) && value >= 4096 && value <= 1048576;
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

/** 兼容用户填写 http://host:port、.../v1、.../v1/chat/completions（含查询参数）三种形式。 */
export function normalizeBaseUrl(raw, tr = aiTranslator()) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { baseUrl: '', chatUrl: '', modelsUrl: '' };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(tr('api.invalidUrl'));
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(tr('api.protocol'));
  }
  parsed.hash = '';
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const withPath = (pathname) => {
    const u = new URL(parsed.href);
    u.pathname = pathname;
    return u.toString();
  };
  const baseUrl = withPath(cleanPath || '/').replace(/\/(?=$|\?)/, '');
  if (/\/chat\/completions$/i.test(cleanPath)) {
    const prefix = cleanPath.replace(/\/chat\/completions$/i, '');
    return { baseUrl, chatUrl: withPath(cleanPath), modelsUrl: withPath(`${prefix}/models`) };
  }
  if (/\/v\d+(?:alpha|beta)?$/i.test(cleanPath) || /\/openai$/i.test(cleanPath)) {
    return { baseUrl, chatUrl: withPath(`${cleanPath}/chat/completions`), modelsUrl: withPath(`${cleanPath}/models`) };
  }
  return { baseUrl, chatUrl: withPath(`${cleanPath}/v1/chat/completions`), modelsUrl: withPath(`${cleanPath}/v1/models`) };
}

export function normalizeAiConfig(raw = {}, existing = DEFAULT_AI_CONFIG, tr = aiTranslator(raw.language)) {
  const prev = { ...DEFAULT_AI_CONFIG, ...(existing || {}) };
  const baseUrlInput = raw.baseUrl !== undefined ? String(raw.baseUrl || '').trim() : prev.baseUrl;
  const nextNorm = baseUrlInput ? normalizeBaseUrl(baseUrlInput, tr).baseUrl : '';
  const prevNorm = prev.baseUrl ? (() => { try { return normalizeBaseUrl(prev.baseUrl).baseUrl; } catch { return prev.baseUrl; } })() : '';
  const urlChanged = nextNorm !== prevNorm;
  const model = raw.model !== undefined ? String(raw.model || '').trim().slice(0, 200) : prev.model;
  // apiKey 传 undefined 表示保持原值，但清空或更换 API 地址时绝不把旧服务的 Key 串发给新地址。
  const apiKey = raw.apiKey !== undefined
    ? String(raw.apiKey || '').trim().slice(0, 500)
    : urlChanged ? '' : prev.apiKey;
  const toolMode = VALID_TOOL_MODES.has(raw.toolMode) ? raw.toolMode : prev.toolMode;
  const reasoningEffort = VALID_REASONING_EFFORTS.has(raw.reasoningEffort) ? raw.reasoningEffort : prev.reasoningEffort;
  const temperature = raw.temperature === undefined ? prev.temperature
    : Math.max(0, Math.min(2, Number(raw.temperature) || 0));
  const maxTokens = raw.maxTokens === undefined ? prev.maxTokens
    : Math.max(0, Math.min(65536, Math.trunc(Number(raw.maxTokens) || 0)));
  const requestedWindow = Number(raw.contextWindow);
  const contextWindow = validContextWindow(requestedWindow) ? requestedWindow : prev.contextWindow;
  const subagentEnabled = raw.subagentEnabled !== undefined ? Boolean(raw.subagentEnabled) : Boolean(prev.subagentEnabled);
  const subagentMaxConcurrency = raw.subagentMaxConcurrency === undefined
    ? clampInt(prev.subagentMaxConcurrency, DEFAULT_AI_CONFIG.subagentMaxConcurrency, 1, 3)
    : clampInt(raw.subagentMaxConcurrency, DEFAULT_AI_CONFIG.subagentMaxConcurrency, 1, 3);
  const subagentMaxSteps = raw.subagentMaxSteps === undefined
    ? clampInt(prev.subagentMaxSteps, DEFAULT_AI_CONFIG.subagentMaxSteps, 2, 12)
    : clampInt(raw.subagentMaxSteps, DEFAULT_AI_CONFIG.subagentMaxSteps, 2, 12);
  return {
    baseUrl: nextNorm,
    model,
    apiKey,
    toolMode,
    reasoningEffort,
    temperature,
    maxTokens,
    contextWindow,
    subagentEnabled,
    subagentMaxConcurrency,
    subagentMaxSteps,
  };
}

export function publicAiConfig(config) {
  const c = { ...DEFAULT_AI_CONFIG, ...(config || {}) };
  return {
    baseUrl: c.baseUrl,
    model: c.model,
    hasApiKey: Boolean(c.apiKey),
    toolMode: c.toolMode,
    reasoningEffort: c.reasoningEffort,
    temperature: c.temperature,
    maxTokens: c.maxTokens,
    contextWindow: c.contextWindow,
    subagentEnabled: Boolean(c.subagentEnabled),
    subagentMaxConcurrency: clampInt(c.subagentMaxConcurrency, DEFAULT_AI_CONFIG.subagentMaxConcurrency, 1, 3),
    subagentMaxSteps: clampInt(c.subagentMaxSteps, DEFAULT_AI_CONFIG.subagentMaxSteps, 2, 12),
  };
}

function scrubSecret(text, apiKey) {
  let out = String(text || '');
  if (apiKey) out = out.replaceAll(apiKey, '***');
  return out;
}

const overheadByLanguage = new Map();
/** 尚未发送过请求时，界面用它预估固定占用：[修改模式, 只读模式]。 */
export function promptOverhead(language) {
  const lang = toolsByLanguage.has(language) ? language : 'zh-CN';
  if (!overheadByLanguage.has(lang)) {
    const tr = aiTranslator(lang);
    const role = estimateTokens(canvasSystemPrompt({}, tr));
    overheadByLanguage.set(lang, { edit: role + toolSchemaTokens(toolsByLanguage.get(lang)), read: role + toolSchemaTokens(readToolsByLanguage.get(lang)) });
  }
  return overheadByLanguage.get(lang);
}

/** 直连模型可用的画布工具。 */
const buildToolDefinitions = tr => [
  {
    name: 'get_git_changes',
    description: tr('tool.get_git_changes'),
    parameters: {
      type: 'object',
      properties: {
        baseRef: { type: 'string', description: tr('tool.get_git_changes.baseRef') },
        targetRef: { type: 'string', description: tr('tool.get_git_changes.targetRef') },
        keywords: { type: 'array', items: { type: 'string' }, maxItems: 12, description: tr('tool.get_git_changes.keywords') },
        excludeCommits: { type: 'array', items: { type: 'string' }, description: tr('tool.get_git_changes.excludeCommits') },
        selectedFiles: { type: 'array', items: { type: 'string' }, minItems: 1, description: tr('tool.get_git_changes.selectedFiles') },
        dataflowScope: { type: 'string', enum: ['changed', 'all'], description: tr('tool.git.dataflowScope') },
        offset: { type: 'integer', minimum: 0, description: tr('tool.offset') },
      },
    },
  },
  {
    name: 'inspect_build_config',
    description: tr('tool.inspect_build_config'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['scan', 'summarize_cproject', 'read'], description: tr('tool.inspect_build_config.action') },
        file: { type: 'string', description: tr('tool.inspect_build_config.file') },
        startLine: { type: 'integer', description: tr('tool.inspect_build_config.startLine') },
        endLine: { type: 'integer', description: tr('tool.inspect_build_config.endLine') },
        query: { type: 'string', description: tr('tool.inspect_build_config.query') },
        encoding: { type: 'string', enum: ['auto', 'cp932', 'utf-8'], description: tr('tool.inspect_build_config.encoding') },
      },
    },
  },
  {
    name: 'find_symbols',
    description: tr('tool.find_symbols'),
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: tr('tool.find_symbols.query') },
        kind: { type: 'string', enum: ['all', 'fn', 'var'], description: tr('tool.find_symbols.kind') },
        limit: { type: 'integer', description: tr('tool.find_symbols.limit') },
      },
    },
  },
  {
    name: 'read_function',
    description: tr('tool.read_function'),
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: tr('tool.read_function.name') },
        names: { type: 'array', maxItems: 6, items: { type: 'string' }, description: tr('tool.read_function.names') },
        encoding: { type: 'string', enum: ['auto', 'cp932', 'utf-8'], description: tr('tool.read_function.encoding') },
      },
    },
  },
  {
    name: 'read_source',
    description: tr('tool.read_source'),
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: tr('tool.read_source.file') },
        startLine: { type: 'integer', description: tr('tool.read_source.startLine') },
        endLine: { type: 'integer', description: tr('tool.read_source.endLine') },
        query: { type: 'string', description: tr('tool.read_source.query') },
        paths: { type: 'array', items: { type: 'string' }, description: tr('tool.read_source.paths') },
        encoding: { type: 'string', enum: ['auto', 'cp932', 'utf-8'], description: tr('tool.read_source.encoding') },
        limit: { type: 'integer', description: tr('tool.read_source.limit') },
      },
    },
  },
  {
    name: 'inspect_indirect_calls',
    description: tr('tool.inspect_indirect_calls'),
    parameters: {
      type: 'object',
      properties: {
        function: { type: 'string', description: tr('tool.inspect_indirect_calls.function') },
        table: { type: 'string', description: tr('tool.inspect_indirect_calls.table') },
        limit: { type: 'integer', description: tr('tool.inspect_indirect_calls.limit') },
      },
    },
  },
  {
    name: 'add_call_edge',
    description: tr('tool.add_call_edge'),
    parameters: {
      type: 'object',
      properties: {
        edges: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          description: tr('tool.add_call_edge.edges'),
          items: {
            type: 'object',
            properties: {
              from: { type: 'string', description: tr('tool.add_call_edge.from') },
              to: { type: 'string', description: tr('tool.add_call_edge.to') },
              line: { type: 'integer', description: tr('tool.add_call_edge.line') },
              via: { type: 'string', description: tr('tool.add_call_edge.via') },
              reason: { type: 'string', description: tr('tool.add_call_edge.edgeReason') },
            },
            required: ['from', 'to'],
          },
        },
        addToCanvas: { type: 'boolean', description: tr('tool.add_call_edge.addToCanvas') },
        includeTasks: { type: 'boolean', description: tr('tool.add_call_edge.includeTasks') },
        remove: { type: 'boolean', description: tr('tool.add_call_edge.remove') },
        reason: { type: 'string', description: tr('tool.add_call_edge.reason') },
      },
      required: ['edges'],
    },
  },
  {
    name: 'add_to_canvas',
    description: tr('tool.add_to_canvas'),
    parameters: {
      type: 'object',
      properties: {
        functions: { type: 'array', items: { type: 'string' }, description: tr('tool.add_to_canvas.functions') },
        vars: { type: 'array', items: { type: 'string' }, description: tr('tool.add_to_canvas.vars') },
        fromGit: { type: 'boolean', description: tr('tool.add_to_canvas.fromGit') },
        baseRef: { type: 'string', description: tr('tool.get_git_changes.baseRef') },
        targetRef: { type: 'string', description: tr('tool.get_git_changes.targetRef') },
        keywords: { type: 'array', items: { type: 'string' }, maxItems: 12, description: tr('tool.get_git_changes.keywords') },
        excludeCommits: { type: 'array', items: { type: 'string' }, description: tr('tool.get_git_changes.excludeCommits') },
        selectedFiles: { type: 'array', items: { type: 'string' }, minItems: 1, description: tr('tool.get_git_changes.selectedFiles') },
        snapshotId: { type: 'string', description: tr('tool.add_to_canvas.snapshotId') },
        includePaths: { type: 'array', items: { type: 'string' }, description: tr('tool.add_to_canvas.includePaths') },
        excludePaths: { type: 'array', items: { type: 'string' }, description: tr('tool.add_to_canvas.excludePaths') },
        excludeColorPaths: { type: 'array', items: { type: 'string' }, description: tr('tool.add_to_canvas.excludeColorPaths') },
        includeAllBranches: { type: 'boolean', description: tr('tool.add_to_canvas.includeAllBranches') },
        mode: { type: 'string', enum: ['add', 'replace'], description: tr('tool.add_to_canvas.mode') },
        splitByGroup: { type: 'boolean', description: tr('tool.add_to_canvas.splitByGroup') },
        groups: { type: 'array', minItems: 2, items: { type: 'object', required: ['name', 'functions'], properties: {
          name: { type: 'string' }, functions: { type: 'array', minItems: 1, items: { type: 'string' } },
          vars: { type: 'array', items: { type: 'string' } },
        } }, description: tr('tool.add_to_canvas.groups') },
        bookmarkName: { type: 'string', description: tr('tool.add_to_canvas.bookmarkName') },
        includeTasks: { type: 'boolean', description: tr('tool.add_to_canvas.includeTasks') },
        includeNewCalls: { type: 'boolean', description: tr('tool.add_to_canvas.includeNewCalls') },
        includeDataflow: { type: 'boolean', description: tr('tool.add_to_canvas.includeDataflow') },
        dataflowScope: { type: 'string', enum: ['changed', 'all'], description: tr('tool.git.dataflowScope') },
        up: { type: 'integer', description: tr('tool.add_to_canvas.up') },
        down: { type: 'integer', description: tr('tool.add_to_canvas.down') },
        reason: { type: 'string', description: tr('tool.add_to_canvas.reason') },
      },
    },
  },
  {
    name: 'apply_labels',
    description: tr('tool.apply_labels'),
    parameters: {
      type: 'object',
      properties: {
        autoDetect: { type: 'boolean', description: tr('tool.apply_labels.autoDetect') },
        items: {
          type: 'array',
          description: tr('tool.apply_labels.labels'),
          items: {
            type: 'object',
            properties: {
              from: { type: 'string', description: tr('tool.apply_labels.from') },
              to: { type: 'string', description: tr('tool.apply_labels.to') },
              line: { type: 'integer', description: tr('tool.apply_labels.line') },
              preset: { type: 'string', enum: ['task', 'call', 'conn', 'free'], description: tr('tool.apply_labels.preset') },
              text: { type: 'string', description: tr('tool.apply_labels.text') },
              order: { type: 'integer', description: tr('tool.apply_labels.order') },
              note: { type: 'string', description: tr('tool.apply_labels.note') },
            },
            required: ['from', 'to', 'preset'],
          },
        },
      },
    },
  },
  {
    name: 'ask_user',
    description: tr('tool.ask_user'),
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: tr('tool.ask_user.question') },
        options: {
          type: 'array',
          description: tr('tool.ask_user.options'),
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: tr('tool.ask_user.label') },
              description: { type: 'string', description: tr('tool.ask_user.description') },
            },
            required: ['label'],
          },
        },
        allowCustom: { type: 'boolean', description: tr('tool.ask_user.allowCustom') },
      },
      required: ['question'],
    },
  },
  {
    name: 'trace_upstream',
    description: tr('tool.trace_upstream'),
    parameters: {
      type: 'object',
      properties: {
        functions: { type: 'array', items: { type: 'string' }, description: tr('tool.trace_upstream.functions') },
        direction: { type: 'string', enum: ['up', 'down', 'both'], description: tr('tool.trace_upstream.direction') },
        depth: { type: 'integer', minimum: 1, maximum: 6, description: tr('tool.trace_upstream.depth') },
        limit: { type: 'integer', description: tr('tool.trace_upstream.limit') },
        offset: { type: 'integer', minimum: 0, description: tr('tool.offset') },
      },
      required: ['functions'],
    },
  },
  {
    name: 'arrange_canvas',
    description: tr('tool.arrange_canvas'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['inspect', 'tidy', 'move_group', 'align_groups', 'move', 'align', 'reset'] },
        direction: { type: 'string', enum: ['LR', 'TB'], description: tr('tool.arrange_canvas.direction') },
        group: { type: 'string', description: tr('tool.arrange_canvas.group') },
        groups: { type: 'array', maxItems: 100, items: { type: 'string' }, description: tr('tool.arrange_canvas.groups') },
        groupGap: { type: 'number', minimum: 0, description: tr('tool.arrange_canvas.groupGap') },
        x: { type: 'number' },
        y: { type: 'number' },
        dx: { type: 'number' },
        dy: { type: 'number' },
        relativeTo: { type: 'string', description: tr('tool.arrange_canvas.relativeTo') },
        placement: { type: 'string', enum: ['right', 'left', 'below', 'above'] },
        moves: {
          type: 'array',
          maxItems: 200,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: tr('tool.arrange_canvas.id') },
              x: { type: 'number' },
              y: { type: 'number' },
              dx: { type: 'number' },
              dy: { type: 'number' },
              relativeTo: { type: 'string', description: tr('tool.arrange_canvas.reference') },
              placement: { type: 'string', enum: ['right', 'left', 'below', 'above'] },
              gap: { type: 'number', minimum: 0 },
            },
            required: ['id'],
          },
        },
        nodes: { type: 'array', maxItems: 200, items: { type: 'string' } },
        axis: { type: 'string', enum: ['x', 'y'], description: tr('tool.arrange_canvas.axis') },
        distribute: { type: 'boolean' },
        gap: { type: 'number', minimum: 0, description: tr('tool.arrange_canvas.gap') },
        reason: { type: 'string', maxLength: 240 },
      },
      required: ['action'],
    },
  },
  {
    name: 'remove_from_canvas',
    description: tr('tool.remove_from_canvas'),
    parameters: {
      type: 'object',
      properties: {
        functions: { type: 'array', items: { type: 'string' }, description: tr('tool.remove_from_canvas.functions') },
        excludePaths: { type: 'array', items: { type: 'string' }, description: tr('tool.remove_from_canvas.excludePaths') },
        reason: { type: 'string', description: tr('tool.remove_from_canvas.reason') },
      },
    },
  },
  {
    name: 'inspect_dataflow',
    description: tr('tool.inspect_dataflow'),
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: tr('tool.inspect_dataflow.target') },
        peer: { type: 'string', description: tr('tool.inspect_dataflow.peer') },
        dir: { type: 'string', enum: ['in', 'out', 'both'], description: tr('tool.inspect_dataflow.dir') },
        maxPaths: { type: 'integer', minimum: 1, maximum: 20, description: tr('tool.inspect_dataflow.maxPaths') },
        offset: { type: 'integer', minimum: 0, description: tr('tool.offset') },
      },
      required: ['target'],
    },
  },
  {
    name: 'present_logic',
    description: tr('tool.present_logic'),
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: tr('tool.present_logic.root') },
        targets: { type: 'array', items: { type: 'string' }, description: tr('tool.present_logic.targets') },
        direction: { type: 'string', enum: ['up', 'down', 'both'], description: tr('tool.present_logic.direction') },
        depth: { type: 'integer', minimum: 1, maximum: 5, description: tr('tool.present_logic.depth') },
        includeDataflow: { type: 'boolean', description: tr('tool.present_logic.includeDataflow') },
        addToCanvas: { type: 'boolean', description: tr('tool.present_logic.addToCanvas') },
        mode: { type: 'string', enum: ['add', 'replace'], description: tr('tool.present_logic.mode') },
        title: { type: 'string', description: tr('tool.present_logic.title') },
        focusFilter: { type: 'array', items: { type: 'string' }, description: tr('tool.present_logic.focusFilter') },
      },
    },
  },
  {
    name: 'canvas_visual',
    description: tr('tool.canvas_visual'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['highlight', 'play_flow', 'clear'], description: tr('tool.canvas_visual.action') },
        nodeIds: { type: 'array', items: { type: 'string' }, description: tr('tool.canvas_visual.nodeIds') },
        edgeKeys: { type: 'array', items: { type: 'string' }, description: tr('tool.canvas_visual.edgeKeys') },
        label: { type: 'string', description: tr('tool.canvas_visual.label') },
      },
      required: ['action'],
    },
  },
  {
    name: 'diagnose_canvas',
    description: tr('tool.diagnose_canvas'),
    parameters: {
      type: 'object',
      properties: {
        check: { type: 'string', enum: ['all', 'orphans', 'indirect', 'labels', 'layout'], description: tr('tool.diagnose_canvas.check') },
      },
    },
  },
  {
    name: 'manage_bookmarks',
    description: tr('tool.manage_bookmarks'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'save', 'update', 'checkpoint', 'delete'], description: tr('tool.manage_bookmarks.action') },
        name: { type: 'string', description: tr('tool.manage_bookmarks.name') },
        id: { type: 'integer', description: tr('tool.manage_bookmarks.id') },
        checkpointName: { type: 'string', description: tr('tool.manage_bookmarks.checkpointName') },
      },
      required: ['action'],
    },
  },
  {
    name: 'run_subagent',
    description: tr('tool.run_subagent'),
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 3,
          description: tr('tool.run_subagent.tasks'),
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: tr('tool.run_subagent.title') },
              goal: { type: 'string', description: tr('tool.run_subagent.goal') },
              seedSymbols: { type: 'array', items: { type: 'string' }, description: tr('tool.run_subagent.seedSymbols') },
            },
            required: ['title', 'goal'],
          },
        },
      },
      required: ['tasks'],
    },
  },
];

const toolsByLanguage = new Map(SUPPORTED_LANGS.map(lang => [lang, buildToolDefinitions(aiTranslator(lang))]));
// 只读轮次不向模型列出会被拦截的写入工具，其余工具也只保留可用的动作。
const READ_TURN_ACTIONS = { arrange_canvas: ['inspect'], manage_bookmarks: ['list'] };
const readToolsByLanguage = new Map([...toolsByLanguage].map(([lang, definitions]) => [lang, definitions
  .filter(tool => !['add_call_edge', 'add_to_canvas', 'apply_labels', 'remove_from_canvas'].includes(tool.name))
  .map(tool => {
    const { properties, ...schema } = tool.parameters;
    if (READ_TURN_ACTIONS[tool.name]) return { ...tool, parameters: { ...schema, properties: {
      action: { ...properties.action, enum: READ_TURN_ACTIONS[tool.name] } } } };
    if (tool.name !== 'present_logic') return tool;
    const { mode, ...rest } = properties;
    return { ...tool, parameters: { ...schema, required: ['addToCanvas'],
      properties: { ...rest, addToCanvas: { ...properties.addToCanvas, enum: [false] } } } };
  })]));
export const AGENT_TOOLS = toolsByLanguage.get('zh-CN');
const KEEP_ALL_LABELS = new Set(SUPPORTED_LANGS.map(lang => aiTranslator(lang)('keepAll')));

export const SUBAGENT_READONLY_TOOLS = new Set([
  'find_symbols',
  'read_function',
  'read_source',
  'trace_upstream',
  'inspect_indirect_calls',
  'inspect_dataflow',
  'inspect_build_config',
  'get_git_changes',
  'diagnose_canvas',
]);

// Keep the read-only boundary explicit when adding tools with new side effects.
export function isReadOnlyAiTool(name, args = {}) {
  return SUBAGENT_READONLY_TOOLS.has(name) || name === 'ask_user' || name === 'run_subagent' ||
    (name === 'canvas_visual' && ['highlight', 'play_flow', 'clear'].includes(args.action)) ||
    (name === 'manage_bookmarks' && args.action === 'list') ||
    (name === 'arrange_canvas' && args.action === 'inspect') ||
    (name === 'present_logic' && args.addToCanvas === false);
}

export function toolTarget(args = {}) {
  const values = [args.action, args.file, args.name, args.id, args.root, args.functions, args.names,
    args.targets, args.caller, args.callee, args.query].flat();
  return values.filter(value => typeof value === 'string').map(value => value.replace(/[\r\n\t]+/g, ' ').trim())
    .filter(Boolean).slice(0, 3).join(' · ').slice(0, 100);
}

const TOOL_NAME_SET = new Set(AGENT_TOOLS.map(t => t.name));

function resolveAllowedToolDefs(allowedTools, language, readTurn = false) {
  const definitions = toolsByLanguage.get(language) || AGENT_TOOLS;
  if (!allowedTools) return readTurn ? readToolsByLanguage.get(language) || readToolsByLanguage.get('zh-CN') : definitions;
  const set = allowedTools instanceof Set ? allowedTools : new Set(Array.isArray(allowedTools) ? allowedTools : []);
  return definitions.filter(t => set.has(t.name));
}

const schemaTokens = new WeakMap();
function toolSchemaTokens(toolDefs) {
  if (!schemaTokens.has(toolDefs)) schemaTokens.set(toolDefs, estimateTokens(JSON.stringify(openAiToolsPayload(toolDefs))));
  return schemaTokens.get(toolDefs);
}

/** 按实际送入模板的正文估算。JSON 转义符不会发给模型，计入会让代码和多行文本偏高。 */
function messageTokens(message) {
  let total = MESSAGE_TOKENS + tokenWeight(message.name);
  for (const part of Array.isArray(message.content) ? message.content : [message.content]) {
    if (part?.type === 'image_url') total += IMAGE_TOKENS;
    else total += tokenWeight(typeof part === 'string' ? part : part?.text);
  }
  const functions = [...(message.tool_calls || []).map(call => call.function), message.function_call].filter(Boolean);
  for (const fn of functions) total += MESSAGE_TOKENS + tokenWeight(fn.name) + tokenWeight(fn.arguments);
  return total;
}

export function estimateMessagesTokens(messages, includeTools = false, toolDefs = AGENT_TOOLS) {
  return Math.ceil(messages.reduce((total, message) => total + messageTokens(message), includeTools ? toolSchemaTokens(toolDefs) : 0));
}

// 压缩摘要代替了更早的全部对话，裁剪时最后才动它。
const summaryMessages = new WeakSet();

/** 仅裁剪 [start, end) 中的旧对话，返回移除的条数；移除提问时也移除它后面的回答。 */
function trimOldTurns(messages, start, end, excessTokens, excessCount = 0) {
  let freed = 0, count = 0;
  if (start < end && summaryMessages.has(messages[start])) start++;
  while (start + count < end) {
    const message = messages[start + count];
    if (freed >= excessTokens && count >= excessCount && !(count && message.role === 'assistant')) break;
    freed += estimateMessagesTokens([message]);
    count++;
  }
  if (count) messages.splice(start, count);
  return count;
}

const translators = SUPPORTED_LANGS.map(lang => aiTranslator(lang));
const recordPrefixes = ['userPrefix', 'assistantPrefix', 'filesPrefix', 'notesPrefix'].flatMap(key => translators.map(tr => tr(key)));
const notesPrefixes = translators.map(tr => tr('notesPrefix'));
const summaryHeaders = new Set(translators.map(tr => tr('summaryHeader')));
const omittedLines = translators.map(tr => new RegExp('^' + tr('factsCut', { n: '#' }).replace(/[()]/g, '\\$&').replace('#', '(\\d+)') + '$'));

/** 摘要由逐条记录组成。拆回记录后才能只舍去最早的几条，而不是整份丢掉；已略去的条数继续累加。 */
function splitSummary(text) {
  const records = [];
  let omitted = 0;
  for (const line of text.split('\n')) {
    const cut = omittedLines.map(pattern => pattern.exec(line)?.[1]).find(Boolean);
    if (cut) omitted += Number(cut);
    else if (summaryHeaders.has(line) && !records.length) continue;
    else if (!records.length || recordPrefixes.some(prefix => line.startsWith(prefix))) records.push(line);
    else records[records.length - 1] += '\n' + line;
  }
  return { records, omitted };
}

/** 超出预算时先舍去最早的记录，写明一共略去多少条。至少留下最新的一条。 */
function fitRecords(records, omitted, budget, tr) {
  let tokens = records.reduce((sum, record) => sum + tokenWeight(record), 0), dropped = 0;
  while (tokens > budget && records.length - dropped > 1) tokens -= tokenWeight(records[dropped++]);
  return [...(omitted + dropped ? [tr('factsCut', { n: omitted + dropped })] : []), ...records.slice(dropped)];
}

/** 其余对话都已移除仍放不下时，才缩短摘要本身。 */
function shortenSummary(messages, excessTokens, tr) {
  const summary = excessTokens > 0 && messages.find(message => summaryMessages.has(message));
  if (!summary) return;
  const { records, omitted } = splitSummary(summary.content);
  summary.content = [tr('summaryHeader'), ...fitRecords(records, omitted, tokenWeight(summary.content) - excessTokens - 40, tr)].join('\n');
}

function openAiToolsPayload(toolDefs = AGENT_TOOLS) {
  return toolDefs.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function authHeaders(apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

function formatUiContextSelections(ui, tr) {
  if (!ui || typeof ui !== 'object') return { multi: false, selections: [] };
  const selectedNode = ui.selectedNode ?? (ui.kind === 'node' ? ui : null);
  const selectedEdge = ui.selectedEdge ?? (ui.kind === 'edge' ? ui : null);
  const selectedFile = ui.selectedFile ?? (ui.kind === 'file' ? ui : null);
  const selectedPair = ui.selectedPair ?? (ui.kind === 'pair' ? ui : null);
  const selectedDataflow = ui.selectedDataflow ?? (ui.kind === 'dataflow' ? ui : null);
  const location = (file, line) => {
    if (!line) return file;
    return file ? `${file}:${line}` : tr('line', { line });
  };
  const formatSelection = (kind, item) => {
    if (!item) return '';
    if (kind === 'node') {
      const id = typeof item === 'string' ? item : item.id || item.name;
      const file = item.file ?? item.path;
      // 完整 ID 已含文件路径，只补行号；同名定义写明是哪一个，避免换成别的车型。
      const source = location(file && String(id).startsWith(file + '::') ? '' : file, item.line ?? item.startLine);
      const twin = item.sameName > 1 ? tr('twin', { tag: item.variant, n: item.sameName - 1 }) : '';
      return `${item.nodeKind === 'var' ? tr('variable') : tr('node')} ${[id, source, twin].filter(Boolean).join(tr('listSep'))}`;
    }
    if (kind === 'edge') {
      const { from, to, id, edgeKey, file, line, labels, label } = item;
      const endpoints = typeof item === 'string' ? item : from && to ? `${from} → ${to}` : '';
      const texts = (Array.isArray(labels) ? labels : [labels ?? label])
        .map(value => typeof value === 'string' ? value : value?.text).filter(Boolean);
      const tagText = texts.length ? tr('edgeTags', { tags: texts.join(tr('itemSep')) }) : '';
      return tr('edge', { value: [endpoints, edgeKey ?? id, location(file, line), tagText].filter(Boolean).join(tr('listSep')) });
    }
    if (kind === 'pair') {
      const fromLabel = item.fromId || item.fromName || '';
      const toLabel = item.toId || item.toName || '';
      if (!fromLabel || !toLabel) return '';
      const parts = [tr('pair', { from: fromLabel, to: toLabel })];
      const vis = Array.isArray(item.visiblePaths) ? item.visiblePaths.length : 0;
      const rw = Array.isArray(item.rwPaths) ? item.rwPaths.length : 0;
      const sharedVars = Array.isArray(item.sharedVars)
        ? item.sharedVars.slice(0, 6).map(v => v.name || v.id || v).filter(Boolean)
        : [];
      if (vis) parts.push(tr('visiblePaths', { n: vis }));
      if (rw) parts.push(tr('rwPaths', { n: rw }));
      if (sharedVars.length) parts.push(tr('sharedVars', { vars: sharedVars.join(tr('itemSep')) }));
      return parts.join(tr('listSep'));
    }
    if (kind === 'dataflow') {
      const target = item.targetId || item.targetName || item.id || item.name || '';
      if (!target) return '';
      const dirText = item.dir === 'in' ? tr('directionIn') : item.dir === 'both' ? tr('directionBoth') : tr('directionOut');
      const parts = [tr('flow', { target, dir: dirText })];
      if (typeof item.focused?.path === 'string') parts.push(tr('flow.focused') + ' ' + item.focused.path.slice(0, 640));
      const addSummary = (label, values, budget) => {
        const kept = [];
        for (const value of (Array.isArray(values) ? values : []).slice(0, 16)) {
          if (typeof value !== 'string' || !value) continue;
          if (value.length > budget) break;
          kept.push(value);
          budget -= value.length + 1;
        }
        if (kept.length) parts.push(label + ' ' + kept.join(tr('itemSep')));
      };
      addSummary(tr('flow.writers'), item.writers, 500);
      addSummary(tr('flow.readers'), item.readers, 500);
      addSummary(tr('flow.edges'), item.edges, 1200);
      if (Array.isArray(item.vars) && item.vars.length) {
        parts.push(tr('relatedVars', { vars: item.vars.slice(0, 6).map(v => v.name || v).join(tr('itemSep')) }));
      }
      if (Array.isArray(item.peers) && item.peers.length) {
        parts.push(tr('relatedFns', { names: item.peers.slice(0, 6).map(p => p.name || p).join(tr('itemSep')) }));
      }
      return parts.join(tr('listSep'));
    }
    if (kind !== 'file') return '';
    const file = typeof item === 'string' ? item : item.path || item.file;
    return file ? tr('file', { file }) : '';
  };
  if (ui.items?.length) {
    return {
      multi: true,
      selections: ui.items.map(item => formatSelection(item?.kind, item)).filter(Boolean),
    };
  }
  return {
    multi: false,
    selections: [
      formatSelection('node', selectedNode),
      formatSelection('edge', selectedEdge),
      formatSelection('pair', selectedPair),
      formatSelection('dataflow', selectedDataflow),
      formatSelection('file', selectedFile),
    ].filter(Boolean),
  };
}

function formatCodeAttachments(files, tr, maxChars = MAX_CODE_ATTACHMENT_CHARS * files.length) {
  if (!files.length) return [];
  const lines = [tr('attachmentHeader')];
  const perFile = Math.floor(maxChars / files.length);
  for (const file of files) {
    const range = file.endLine ? ` (L${file.startLine || 1}-L${file.endLine}${file.totalLines ? tr('totalLines', { n: file.totalLines }) : ''})` : '';
    lines.push(tr('attachmentName', { name: file.name, range }), file.content.slice(0, perFile));
    if (file.truncated || file.content.length > perFile) lines.push(tr('truncated'));
    lines.push(tr('end'));
  }
  return lines;
}

function buildTurnUserText(userText, uiContext, attachments, tr) {
  const sections = [];
  const { selections } = formatUiContextSelections(uiContext, tr);
  if (selections.length) {
    const multi = selections.length > 1;
    const header = multi
      ? tr('contextMulti', { n: selections.length })
      : tr('contextSingle');
    const body = selections.map((text, index) => (multi ? `${index + 1}. ${text}` : `- ${text}`)).join('\n');
    const contextParts = [
      '<current_turn_context scope="this-turn-only">',
      header,
      body,
    ];
    if (uiContext?.relationIntent && uiContext.relationIntent !== 'auto') {
      contextParts.push(tr('intent', { intent: tr('intent.' + uiContext.relationIntent) }));
    }
    if (typeof uiContext?.enrichment === 'string' && uiContext.enrichment.trim()) {
      contextParts.push(tr('evidence'), uiContext.enrichment.trim());
    }
    contextParts.push(
      tr('contextRule'),
      '</current_turn_context>',
    );
    sections.push(...contextParts);
  } else if (typeof uiContext?.enrichment === 'string' && uiContext.enrichment.trim()) {
    sections.push(
      '<current_turn_context scope="this-turn-only">',
      tr('evidence'),
      uiContext.enrichment.trim(),
      '</current_turn_context>',
    );
  }
  sections.push(...formatCodeAttachments(attachments, tr));
  if (!sections.length) return userText;
  sections.push('', tr('userQuestion'), userText);
  return sections.join('\n');
}

function canvasSystemPrompt(context, tr) {
  const ctxLines = [
    tr('project', { name: context.projectName || tr('unnamed'), fn: context.fnCount ?? 0, vars: context.varCount ?? 0 }),
    tr('roots', { roots: context.canvasRoots?.join(', ') || tr('empty') }),
  ];
  if (context.gitDirtyFiles?.length) {
    ctxLines.push(tr('dirty', { count: context.gitDirtyFiles.length, files: context.gitDirtyFiles.slice(0, 15).join(', ') + (context.gitDirtyFiles.length > 15 ? '…' : '') }));
  } else if (context.isGitRepo) {
    ctxLines.push(tr('clean'));
  }
  if (context.gitDraw?.refs) {
    ctxLines.push(tr('git.selected', context.gitDraw.refs));
    if (context.gitDraw.picked) {
      const { excludeCommits, selectedFiles } = context.gitDraw.refs;
      ctxLines.push(tr('git.filters', { commits: excludeCommits.length, files: selectedFiles?.length ?? '*' }));
    }
  }
  if (context.gitDraw?.part) ctxLines.push(tr('git.topic', { part: context.gitDraw.part }));
  if (context.tasks?.length) {
    ctxLines.push(tr('tasks', { tasks: context.tasks.slice(0, 10).join(', ') }));
  }

  const base = [
    tr('role'),
    tr('language'),
    ...(context.readOnly === true ? [tr('readOnlyTurn')] : []),
    tr('principles'),
    tr('verify'),
    tr('git'),
    tr('git.scope'),
    tr('git.access'),
    tr('canvas.continue'),
    tr('present'),
    tr('analyze'),
    tr('labels'),
    tr('ambiguity'),
    tr('anchor'),
    tr('scope'),
    tr('indirect'),
    tr('finish'),
    tr('shape'),
    '',
    tr('environment'),
    ...ctxLines,
  ];

  return base.join('\n');
}

function buildSystemPrompt(role, promptToolMode, toolDefs, tr) {
  if (!promptToolMode) return role;
  return [
    role, '',
    tr('toolFormat'),
    tr('toolExample'),
    tr('available'),
    ...toolDefs.map(t => `- ${t.name}: ${t.description} ${tr('parameters')}: ${JSON.stringify(t.parameters)}`),
  ].join('\n');
}

/** 从纯文本回复里提取工具调用，默认接受全部工具名。 */
export const parsePromptToolCalls = (text, allowedNames = TOOL_NAME_SET, options) => parseTextCalls(text, allowedNames, options);

/** 只认提到工具、函数调用或消息角色的报错。模型名、温度等参数写错时改用兼容模式没有用，还会盖住真正的原因。 */
export function isToolUnsupportedError(status, bodyText) {
  if (![400, 404, 422, 500, 501].includes(status)) return false;
  return /\btools?\b|tool[_-]?(?:choice|calls?|use)|function[ _-]?call|\bfunctions\b|\broles?\b/i.test(String(bodyText || ''));
}

export function isReasoningUnsupportedError(status, bodyText) {
  if (![400, 422].includes(status)) return false;
  const text = String(bodyText || '');
  if (/reasoning|thinking|chat_template_kwargs/i.test(text)) return true;
  if (/tool|function|role/i.test(text)) return false;
  return /extra_forbidden|unrecognized|unknown\s+(?:field|param|parameter|property)|additional\s+properties|not\s+permitted/i.test(text);
}

function buildReasoningPayload(effort) {
  if (effort === 'off') return { enable_thinking: false, chat_template_kwargs: { enable_thinking: false } };
  if (['low', 'medium', 'high'].includes(effort)) return { reasoning_effort: effort };
  return {};
}

/** 把已包含 tool_calls / role:tool / role:function 的会话无损转为纯 system/user/assistant，避免回退时重跑写工具。 */
function convertMessagesToPromptMode(messages, systemPrompt, tr) {
  const out = [{ role: 'system', content: systemPrompt }];
  let pendingToolTexts = [];
  const flushTools = () => {
    if (!pendingToolTexts.length) return;
    out.push({
      role: 'user',
      content: `${pendingToolTexts.join('\n\n')}\n${tr('continue')}`,
    });
    pendingToolTexts = [];
  };
  for (let i = 1; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'tool' || m.role === 'function') {
      pendingToolTexts.push(`${tr('toolOutput', { name: m.name || '' })}\n${m.content || ''}`);
      continue;
    }
    flushTools();
    if (m.role === 'assistant' && !summaryMessages.has(m)) {
      const textParts = [];
      if (typeof m.content === 'string' && m.content.trim()) textParts.push(m.content.trim());
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        for (const tc of m.tool_calls) {
          textParts.push(`<tool_call>${JSON.stringify({ name: tc.function?.name, arguments: safeJsonParse(tc.function?.arguments) ?? {} })}</tool_call>`);
        }
      } else if (m.function_call?.name) {
        textParts.push(`<tool_call>${JSON.stringify({ name: m.function_call.name, arguments: safeJsonParse(m.function_call.arguments) ?? {} })}</tool_call>`);
      }
      out.push({ role: 'assistant', content: textParts.join('\n') || '…' });
    } else {
      out.push(m);
    }
  }
  flushTools();
  return out;
}

async function withResponseReader(body, signal, read) {
  signal.throwIfAborted();
  const reader = body.getReader();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    void reader.cancel(signal.reason).catch(() => {});
    reader.releaseLock();
  };
  signal.addEventListener('abort', release, { once: true });
  try {
    const value = await read(reader);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener('abort', release);
    release();
  }
}

async function readResponseText(res, signal, onProgress = () => {}) {
  if (!res.body?.getReader) return res.text();
  return withResponseReader(res.body, signal, async (reader) => {
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return text + decoder.decode();
      onProgress();
      text += decoder.decode(value, { stream: true });
    }
  });
}

const MAX_REQUEST_RETRIES = 2;
const RETRY_STATUS = new Set([408, 425, 429, 502, 503, 504, 529]);
const TRANSIENT_CODES = new Set(['ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
const networkCode = error => error?.cause?.code ?? error?.cause?.errors?.[0]?.code ?? error?.code ?? '';

function retryDelay(attempt, retryAfter) {
  // Retry-After 可以是秒数，也可以是 HTTP 日期。
  const seconds = Number(retryAfter);
  const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
  return wait > 0 ? Math.min(10_000, wait) : 400 * 3 ** attempt;
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const done = () => { signal?.removeEventListener('abort', cancel); resolve(); };
    const timer = setTimeout(done, ms);
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

/** 「fetch failed」对使用者没有意义，改成能照着做的说明。 */
function explainNetworkError(error, url, tr) {
  const code = networkCode(error);
  const { host } = new URL(url);
  const key = code === 'ECONNREFUSED' || error?.cause?.message === 'bad port' ? 'api.refused'
    : ['ENOTFOUND', 'EAI_AGAIN'].includes(code) ? 'api.unknownHost'
      : /TLS|SSL|CERT|SIGNED/.test(code) ? 'api.tls'
        : TRANSIENT_CODES.has(code) || ['EHOSTUNREACH', 'ENETUNREACH'].includes(code) || error?.message === 'fetch failed' ? 'api.unreachable' : '';
  return key ? Object.assign(new Error(tr(key, { host, code }), { cause: error }), { errorCode: 'transport' }) : error;
}

function statusHint(status, tr) {
  if (status === 401 || status === 403) return tr('api.hintKey');
  if (status === 404) return tr('api.hintNotFound');
  if (status === 429) return tr('api.hintRate');
  return status >= 500 ? tr('api.hintServer') : '';
}

/** 服务端实际窗口小于配置值时的各种报错写法。 */
export function isContextOverflowError(status, bodyText) {
  return [400, 413, 422, 500].includes(status) &&
    /context[ _-]?(?:length|window|size)|maximum context|n_ctx|too many tokens|prompt is too long|input is too long|exceeds? (?:the )?(?:maximum|max|available|model).{0,40}tokens?/i.test(String(bodyText || ''));
}

async function fetchJson(url, options, fetchImpl, { timeoutMs = DEFAULT_TIMEOUT_MS, signal, readStream, tr }) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const requestSignal = controller.signal;
  const onParentAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onParentAbort, { once: true });

  let timer;
  const resetTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(Object.assign(new Error(tr('api.timeout', { n: Math.round(timeoutMs / 1000) })), { errorCode: 'transport' })), timeoutMs);
  };
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(requestSignal.reason);
    requestSignal.addEventListener('abort', onAbort, { once: true });
  });
  const request = async () => {
    const res = await fetchImpl(url, { ...options, signal: requestSignal });
    if (requestSignal.aborted) {
      void res.body?.cancel?.(requestSignal.reason).catch(() => {});
      requestSignal.throwIfAborted();
    }
    if (readStream && res.ok && /text\/event-stream/i.test(res.headers?.get('content-type') || '')) {
      resetTimeout();
      const json = await readStream(res.body, requestSignal, resetTimeout);
      return { ok: true, status: res.status, json };
    }
    const text = await readResponseText(res, requestSignal, resetTimeout);
    requestSignal.throwIfAborted();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 错误体 */ }
    // 有的中转把事件流标成 JSON 或纯文本，或者不理会 stream:false，正文开头仍看得出来。
    if (!json && res.ok && /^\s*(?:data|event|id|retry)?:/.test(text)) {
      const read = readStream ?? ((stream, streamSignal, onProgress) => readChatStream(stream, streamSignal, () => {}, () => {}, onProgress, tr));
      json = await read(new Response(text).body, requestSignal, resetTimeout);
    }
    return { ok: res.ok, status: res.status, text, json, retryAfter: res.headers?.get?.('retry-after') };
  };
  resetTimeout();
  try {
    // 自定义 fetch 或响应体即使未响应 AbortSignal，请求也能按时结束。
    return await Promise.race([aborted, request()]);
  } catch (error) {
    throw requestSignal.aborted ? error : explainNetworkError(error, url, tr);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
    requestSignal.removeEventListener('abort', onAbort);
  }
}

function normalizeLineBreaks(text) {
  return text.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n');
}

async function readChatStream(body, signal, onDelta, onChunk, onProgress, tr) {
  const decoder = new TextDecoder();
  const calls = createCallCollector();
  const legacyCall = {};
  const msg = { content: '', reasoning_content: '' };
  const pendingWhitespace = [];
  let emittedText = false;
  const readContent = createContentReader((channel, delta) => {
    signal.throwIfAborted();
    if (channel !== 'text') {
      if (channel === 'thinking') onDelta(channel, delta);
      return;
    }
    // 推迟发送尾部空白，跨数据块合并换行并丢弃正文的首尾空白。
    const visible = delta.trimEnd();
    if (!visible) {
      if (emittedText) pendingWhitespace.push(delta);
      return;
    }
    const text = emittedText ? pendingWhitespace.join('') + visible : visible.trimStart();
    pendingWhitespace.length = 0;
    if (visible.length < delta.length) pendingWhitespace.push(delta.slice(visible.length));
    emittedText = true;
    onDelta('text', normalizeLineBreaks(text));
  });
  let finishReason;
  let usage;
  let seenChoice = false;
  let done = false;
  let buffer = '';

  const consume = (frame) => {
    signal.throwIfAborted();
    if (frame.length > MAX_SSE_FRAME_CHARS) throw new Error(tr('api.frame'));
    const data = frame.split(/\r\n|[\r\n]/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, '')).join('\n').trim();
    if (!data) return;
    if (data === '[DONE]') {
      done = true;
      return;
    }
    let chunk;
    try { chunk = JSON.parse(data); } catch { throw new Error(tr('api.sseJson')); }
    if (chunk?.error) throw new Error(providerMessage(chunk) || tr('api.streamError'));
    usage = chunk?.usage ?? usage;
    const choice = chunk?.choices?.find((item, index) => item && (item.index ?? index) === 0);
    if (!choice) return;
    seenChoice = true;
    finishReason = choice.finish_reason || finishReason;
    const delta = choice.delta ?? {};
    const thoughts = [];
    const content = flattenContent(delta.content, thoughts);
    const reasoning = delta.reasoning_content ?? delta.reasoning ?? delta.thinking;
    if (typeof reasoning === 'string' && reasoning) thoughts.unshift(reasoning);
    if (thoughts.length) {
      const text = thoughts.join('\n');
      msg.reasoning_content += text;
      onDelta('thinking', text);
    }
    msg.content += content;
    readContent(content);
    signal.throwIfAborted();
    calls.add(delta.tool_calls);
    mergeFunctionDelta(legacyCall, delta.function_call);
    const hasDelta = content || thoughts.length || delta.function_call || delta.tool_calls?.length;
    if (hasDelta || choice.finish_reason) onProgress();
    if (hasDelta) {
      const toolDeltas = delta.tool_calls?.map(call => call.function) ?? [delta.function_call];
      const toolText = toolDeltas.map(fn => (fn?.name ?? '') + (fn?.arguments ?? '')).join('');
      onChunk(content + thoughts.join('') + toolText);
    }
  };

  if (!body) throw new Error(tr('api.noBody'));
  let trailerTimer;
  try {
    await withResponseReader(body, signal, async (reader) => {
      let trailerDeadline;
      while (!done) {
        signal.throwIfAborted();
        // finish_reason 后只短暂等候用量统计和 [DONE]，兼容不主动关闭连接的接口。
        if (finishReason && !trailerDeadline) {
          trailerDeadline = new Promise(resolve => {
            trailerTimer = setTimeout(() => resolve({ done: true }), SSE_TRAILER_TIMEOUT_MS);
          });
        }
        const pending = reader.read();
        const chunk = await (trailerDeadline ? Promise.race([pending, trailerDeadline]) : pending);
        signal.throwIfAborted();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary;
        while (!done && (boundary = SSE_FRAME_SEPARATOR.exec(buffer))) {
          consume(buffer.slice(0, boundary.index));
          buffer = buffer.slice(boundary.index + boundary[0].length);
        }
        if (!done && buffer.length > MAX_SSE_FRAME_CHARS) throw new Error(tr('api.frame'));
      }
    });
  } finally {
    clearTimeout(trailerTimer);
  }
  if (!done && (buffer += decoder.decode()).trim()) consume(buffer);
  if (!seenChoice || (!done && !finishReason)) throw new Error(tr('api.interrupted'));
  readContent('', true);
  const toolCalls = calls.list();
  // 参数读不懂的调用退回给模型重发；连名称都没有的无从退回，只能当作传输不完整。
  if (finishReason !== 'length' && finishReason !== 'content_filter' &&
      [...toolCalls.map(call => call.function), ...(Object.keys(legacyCall).length ? [legacyCall] : [])].some(fn => !fn.name)) {
    throw new Error(tr('api.incomplete'));
  }
  if (toolCalls.length) msg.tool_calls = toolCalls;
  if (legacyCall.name) msg.function_call = legacyCall;
  return { choices: [{ message: msg, finish_reason: finishReason }], usage };
}

function createMetrics(config, contextEstTokens, onEvent, onReport = null, context = null) {
  const startedAt = Date.now();
  let firstTokenAt = null;
  let lastReport = null;
  let completionEstimate = 0;
  const report = (usage, now = Date.now(), isFinal = false) => {
    const rawPrompt = usage?.prompt_tokens ?? usage?.input_tokens;
    const rawCompletion = usage?.completion_tokens ?? usage?.output_tokens;
    const promptTokens = Number.isFinite(rawPrompt) ? rawPrompt : contextEstTokens;
    const completionTokens = Number.isFinite(rawCompletion) ? rawCompletion : Math.ceil(completionEstimate);
    const totalTokens = Number.isFinite(usage?.total_tokens) ? usage.total_tokens : promptTokens + completionTokens;
    const elapsedMs = now - startedAt;
    const generationMs = firstTokenAt !== null ? now - firstTokenAt : elapsedMs;
    const rateMs = isFinal && generationMs < 80 ? elapsedMs : generationMs;
    const tokPerSec = completionTokens > 0 && rateMs >= 80
      ? Math.round(completionTokens * 10000 / rateMs) / 10 : 0;
    const payload = {
      type: 'metrics',
      promptTokens,
      completionTokens,
      totalTokens,
      contextEstTokens,
      contextWindow: config.contextWindow,
      tokPerSec,
      elapsedMs,
      estimated: !Number.isFinite(rawPrompt) || !Number.isFinite(rawCompletion),
      ...(context && { context }),
    };
    onReport?.(payload);
    onEvent(payload);
    lastReport = now;
  };
  return {
    chunk(text) {
      const now = Date.now();
      firstTokenAt ??= now;
      completionEstimate += tokenWeight(text);
      if (lastReport === null || now - lastReport >= 250) report(null, now, false);
    },
    finish(json) {
      const msg = json?.choices?.[0]?.message;
      if (firstTokenAt === null && msg) {
        completionEstimate = tokenWeight(JSON.stringify([
          msg.content, msg.reasoning_content ?? msg.reasoning ?? msg.thinking, msg.tool_calls ?? msg.function_call,
        ]));
      }
      report(json?.usage, Date.now(), true);
    },
  };
}

export async function listModels(config, { fetchImpl = fetch, signal = null, language } = {}) {
  const tr = aiTranslator(language);
  const { modelsUrl } = normalizeBaseUrl(config?.baseUrl, tr);
  if (!modelsUrl) throw new Error(tr('api.enterUrl'));
  const res = await fetchJson(modelsUrl, {
    method: 'GET',
    headers: authHeaders(config.apiKey),
  }, fetchImpl, { timeoutMs: 15_000, signal, tr });
  if (!res.ok) {
    const rawMsg = providerMessage(res.json) || res.text || `HTTP ${res.status}`;
    const msg = scrubSecret(rawMsg, config.apiKey).slice(0, 200);
    throw new Error([tr('api.listFail', { msg }), statusHint(res.status, tr)].filter(Boolean).join('\n'));
  }
  if (!res.json || typeof res.json !== 'object') throw new Error(tr('api.listInvalid'));
  const rawList = Array.isArray(res.json.data) ? res.json.data
    : Array.isArray(res.json.models) ? res.json.models
    : Array.isArray(res.json) ? res.json : [];
  const models = [...new Set(rawList.map(item => typeof item === 'string' ? item : item?.id || item?.name).filter(Boolean))];
  return { ok: true, models };
}

export async function testConnection(config, { fetchImpl = fetch, signal = null, language } = {}) {
  const tr = aiTranslator(language);
  const { chatUrl } = normalizeBaseUrl(config?.baseUrl, tr);
  if (!chatUrl) throw new Error(tr('api.enterUrl'));
  if (!config?.model) throw new Error(tr('api.enterModel'));
  const started = Date.now();
  const body = {
    model: config.model,
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 16,
    temperature: 0,
    stream: false,
  };
  const res = await fetchJson(chatUrl, {
    method: 'POST',
    headers: authHeaders(config.apiKey),
    body: JSON.stringify(body),
  }, fetchImpl, { timeoutMs: 30_000, signal, tr });
  if (!res.ok) {
    const rawMsg = providerMessage(res.json) || res.text || `HTTP ${res.status}`;
    const msg = scrubSecret(rawMsg, config.apiKey).slice(0, 240);
    throw new Error([tr('api.connectFail', { code: res.status, msg }), statusHint(res.status, tr)].filter(Boolean).join('\n'));
  }
  const message = res.json?.choices?.[0]?.message;
  if (!res.json || !Array.isArray(res.json.choices) || !message) {
    const detail = scrubSecret(providerMessage(res.json), config.apiKey).slice(0, 240);
    throw new Error(detail ? tr('api.connectFail', { code: res.status, msg: detail }) : tr('api.invalidChat'));
  }
  const { text } = extractThinkingAndText(message.content ?? '', message.reasoning_content ?? '');
  return { ok: true, latencyMs: Date.now() - started, model: res.json.model || config.model, reply: text.slice(0, 80) };
}

function summarizeToolResult(name, result, tr) {
  if (result?.ok === false) return tr('failed', { error: result.error || tr('unknownError') });
  if (name === 'get_git_changes') {
    if (result.noChanges) return tr('gitClean');
    if (result.noMatch) return tr('git.noMatch');
    return tr('gitChanged', { files: result.totals?.files ?? result.changedFiles?.length ?? 0, functions: result.totals?.functions ?? result.changedFunctions?.length ?? 0 });
  }
  if (name === 'inspect_build_config') {
    if (result.counts) {
      const c = result.counts;
      return tr('buildCounts', { projects: c.cprojects, make: c.makefiles, qac: c.qacFiles, perl: c.perlScripts });
    }
    if (result.file && Array.isArray(result.configurations)) {
      return tr('buildParsed', { file: result.file, n: result.configurations.length });
    }
    if (result.file && result.matches) return tr('fileMatched', { file: result.file, n: result.total ?? result.matches.length });
    if (result.file) return tr('fileReadBuild', { file: result.file, start: result.startLine, end: result.endLine });
    return tr('buildChecked');
  }
  if (name === 'find_symbols') {
    const summary = result.matches
      ? tr('matches', { n: result.total ?? result.matches.length })
      : tr('canvasStats', { roots: result.canvasRoots?.length || 0, tasks: result.tasks?.length || 0 });
    return Array.isArray(result.suggestedLabels) ? tr('suggestedLabels', { summary, n: result.suggestedLabels.length }) : summary;
  }
  if (name === 'read_function') {
    if (Array.isArray(result.items)) return tr('batchSource', { n: result.items.length });
    return tr('sourceReadFunction', { name: result.name || result.id, file: result.file, start: result.startLine, end: result.endLine });
  }
  if (name === 'read_source') {
    if (result.file) return tr('sourceRead', { file: result.file, start: result.startLine, end: result.endLine });
    return tr('sourceMatch', { n: result.total ?? result.matches?.length ?? 0 });
  }
  if (name === 'inspect_indirect_calls') {
    return tr('indirectFound', { calls: (result.indirectCalls?.length || 0) + (result.indirectCallsOmitted || 0), tables: (result.tables?.length || 0) + (result.tablesOmitted || 0) });
  }
  if (name === 'inspect_dataflow') {
    if (result.peer) return tr('flowBetween', { a: result.targetName || result.target, b: result.peerName || result.peer, n: result.rwPaths?.length || 0 });
    const target = result.targetName || result.target;
    if (result.writerCount !== undefined) return tr('flowVariable', { target, writers: result.writerCount, readers: result.readerCount });
    if (result.writeCount !== undefined) return tr('flowFunction', { target, writes: result.writeCount, reads: result.readCount });
    return tr('flowSingle', { target, n: result.chains?.length || 0 });
  }
  if (name === 'present_logic') {
    return tr('walkthrough', { title: result.presentation?.title || result.title || tr('logicTitle'), steps: result.presentation?.steps?.length || 0, chains: result.chains?.length || 0 });
  }
  if (name === 'canvas_visual') {
    if (result.action === 'clear') return tr('highlightClear');
    if (result.action === 'play_flow') return tr('flowPlaying', { n: result.edgeKeys?.length || 0 });
    return tr('highlightCount', { n: result.nodeIds?.length || 0 });
  }
  if (name === 'diagnose_canvas') {
    const count = result.healthReport?.issues?.length ?? result.issues?.length ?? 0;
    return count ? tr('issuesCount', { count }) : tr('issuesNone');
  }
  if (name === 'manage_bookmarks') {
    if (result.action === 'list') return tr('bookmarkCount', { n: result.bookmarks?.length || 0 });
    if (result.action === 'checkpoint') return tr('checkpointMade', { name: result.checkpointName || tr('checkpoint') });
    return tr('bookmarkDone', { action: result.action });
  }
  if (name === 'run_subagent') {
    const count = Array.isArray(result.results) ? result.results.length : 0;
    const okCount = Array.isArray(result.results) ? result.results.filter(r => r.ok !== false).length : 0;
    return tr('subagentDone', { ok: okCount, count });
  }
  if (name === 'add_call_edge') {
    const list = Array.isArray(result.edges) ? result.edges : [];
    const preview = list.slice(0, 3).map(e => `${String(e.from).split('::').pop()}→${String(e.to).split('::').pop()}`).join(tr('itemSep'));
    return tr(result.removed ? 'edgesRemoved' : 'edgesAdded', {
      n: result.removedCount ?? (list.length || result.addedCount || 0), preview: preview ? tr('parenthesis', { value: preview + (list.length > 3 ? '…' : '') }) : '',
    });
  }
  if (name === 'add_to_canvas') {
    const names = Array.isArray(result.addedNames) ? result.addedNames.filter(Boolean) : [];
    const preview = names.length
      ? tr('namePreview', { names: names.slice(0, 6).join(tr('itemSep')), more: names.length > 6 ? tr('totalItems', { n: Math.max(names.length, result.addedCount ?? 0) }) : '' })
      : '';
    const parts = [tr('canvasAdded', { n: result.addedCount ?? result.roots?.length ?? 0, preview })];
    if (result.bookmarks?.length) parts.push(tr('bookmarksMade', { n: result.bookmarks.length }));
    if (result.ambiguous?.length) parts.push(tr('ambiguous', { n: result.ambiguous.length }));
    if (result.notFound?.length) parts.push(tr('notFound', { n: result.notFound.length }));
    if (result.notAdded?.length) parts.push(tr('notAddedCount', { n: result.notAdded.length + (result.notAddedOmitted || 0) }));
    return parts.join(tr('listSep'));
  }
  if (name === 'apply_labels') {
    const summary = tr('labelsWritten', { n: result.applied || 0 });
    return result.skippedCallOrders ? summary + ' ' + tr('labels.skipDispatch', { n: result.skippedCallOrders }) : summary;
  }
  if (name === 'arrange_canvas') {
    if (result.action === 'inspect') return tr('layoutInspected', { n: result.nodes?.length ?? 0 });
    if (result.action === 'reset') return tr('layoutReset');
    if (result.action === 'tidy') return tr('layoutTidied', { n: result.updatedCount });
    if (result.action === 'move_group' || result.action === 'align_groups') return tr('layoutGroup', { n: result.updatedCount });
    return tr('layoutMoved', { n: result.updatedCount });
  }
  if (name === 'remove_from_canvas') {
    const list = Array.isArray(result.removed) ? result.removed : [];
    const shortNames = list.map(id => String(id).split('::').pop()).filter(Boolean);
    const preview = shortNames.length ? tr('parenthesis', { value: shortNames.slice(0, 5).join(tr('itemSep')) + (shortNames.length > 5 ? '…' : '') }) : '';
    return tr('canvasRemoved', { n: result.removedCount ?? (list.length || Number(result.removed) || 0), preview });
  }
  if (name === 'trace_upstream') {
    const traces = result.traces || [], sum = key => traces.reduce((total, trace) => total + (trace[key] || 0), 0);
    if (result.direction === 'down') return tr('tracedCallees', { n: traces.length, callees: sum('calleeCount') });
    const tasks = sum('totalTasks');
    return tr('tracedCalls', { n: traces.length, callers: sum('callerCount'), tasks: tasks ? tr('tracedTasks', { tasks }) : '' });
  }
  return tr('done');
}

const DIGEST_FIELDS = [
  'dataflowScope',
  'snapshotId', 'baseRef', 'targetRef', 'excludeCommits', 'selectedFiles', 'keywords', 'includePaths', 'excludePaths', 'excludeColorPaths', 'includeAllBranches', 'functions', 'vars', 'fromGit', 'splitByGroup', 'includeTasks', 'includeNewCalls', 'includeDataflow', 'down', 'downstreamIds',
  'id', 'file', 'pathBranches', 'needsVehicleChoice', 'isolatedGroups', 'changedFunctions', 'changedFiles', 'changedVars',
  'roots', 'matches', 'upstreamChains', 'applied', 'removed', 'bookmarks', 'edgeKeys', 'error',
  'action', 'axis', 'updatedCount', 'positions', 'target', 'peer', 'direction', 'title',
];

export function summarizeToolDigest(name, args, result, tr = aiTranslator()) {
  const fields = DIGEST_FIELDS.flatMap(key => {
    const value = result?.[key] ?? args?.[key];
    if (value == null || (Array.isArray(value) && !value.length)) return [];
    const items = (Array.isArray(value) ? value : [value]).map(item => {
      if (item && typeof item === 'object') {
        return item.id ?? item.file ?? (item.name && item.functions
          ? [item.name, ...item.functions].join(' ') : JSON.stringify(item));
      }
      return String(item);
    });
    return [{ key, items }];
  });
  const header = String(name ?? '').slice(0, 60) + (result?.ok === false ? ' ' + tr('failedFlag') : '');
  const budget = Math.max(0, 500 - header.length - fields.reduce((sum, field) => sum + field.key.length + 2, 0));
  let remaining = budget;
  const values = fields.map(({ key, items }, index) => {
    const share = Math.floor(remaining / (fields.length - index));
    const full = items.join(', ');
    let value = full;
    if (full.length > share) {
      const fittingItems = [];
      let used = 0;
      for (const item of items) {
        const size = item.length + (fittingItems.length ? 2 : 0);
        if (used + size + 1 > share) break;
        fittingItems.push(item);
        used += size;
      }
      value = (fittingItems.join(', ') || full.slice(0, Math.max(0, share - 1))) + (share ? '…' : '');
    }
    remaining -= value.length;
    return key + '=' + value;
  });
  return [header, ...values].join(' ');
}

function stripThinkText(text) {
  return String(text ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '')
    .trim();
}

function historyContent(message, maxLength = Infinity, maxAttachmentChars = 12_000, { isLatestAssistant = false, includeDetails = true, tr } = {}) {
  const rawText = stripThinkText(message.text ?? message.content ?? '');
  const selectionPrefix = message.role === 'user' && message.selectionSummary
    ? tr('historySelection', { value: String(message.selectionSummary).trim() })
    : '';
  const text = selectionPrefix && !/^\[(?:当时画布选中：|当時の選択：|Selection at the time: )/u.test(rawText)
    ? [selectionPrefix, rawText].filter(Boolean).join('\n')
    : rawText;
  const details = [];
  if (includeDetails && Array.isArray(message.tools)) {
    for (const tool of message.tools) {
      if (!tool?.name && !tool?.digest) continue;
      details.push(tool.digest || [summarizeToolDigest(tool.name, tool.arguments, tool, tr), tool.summary].filter(Boolean).join(' '));
    }
  }
  if ((includeDetails || isLatestAssistant) && Array.isArray(message.questionOptions) && message.questionOptions.length) {
    details.push(tr('historyOptions') + message.questionOptions.map(option => typeof option === 'string'
      ? option : [option?.label, option?.description].filter(Boolean).join(' ')).join(' / '));
  }
  const metadata = details.join('\n').slice(0, maxLength);
  const textBudget = metadata ? Math.max(0, maxLength - metadata.length - 1) : maxLength;
  const files = message.role === 'user' ? sanitizeCodeAttachments(message.attachedFiles) : [];
  // 截断的历史要写明，模型才不会把半段回答当成完整结论。
  const visible = text.length > textBudget ? text.slice(0, textBudget) + '\n' + tr('historyCut', { n: text.length - textBudget }) : text;
  return [visible, metadata, ...formatCodeAttachments(files, tr, maxAttachmentChars)].filter(Boolean).join('\n');
}

export function buildModelHistory(history, maxLength = 4000, maxAttachmentChars = 12_000, tr = aiTranslator()) {
  const filtered = (Array.isArray(history) ? history : [])
    .filter(m => m && ['user', 'assistant'].includes(m.role));
  const lastAssistantIdx = filtered.findLastIndex(m => m.role === 'assistant');
  return filtered.map((m, idx) => {
    const isLatestAssistant = idx === lastAssistantIdx;
    // 压缩摘要代替了更早的全部消息，不按单条消息的上限截断。
    const content = historyContent(m, m.isSummary ? Infinity : maxLength, maxAttachmentChars, {
      isLatestAssistant, tr,
      includeDetails: false,
    });
    const message = { role: m.role, content };
    if (m.isSummary) summaryMessages.add(message);
    return message;
  }).filter(m => m.content);
}

/** 先按分隔符切词再判断，长段中文里不会反复回溯。 */
function fileReferences(text) {
  return (text.match(/[\p{L}\d_.:/\\$-]+/gu) || []).map(word => word.replace(/[.:/\\-]+$/, '')).filter(word => word.length <= 300 &&
    (/\.(?:c|h|cc|cpp|hpp|arxml|oil|json)(?:::[\w$]+)?$/i.test(word) || /^z\d+$/i.test(word) || /[\w-][/\\][\w.-]/.test(word)));
}

export async function compactConversation({ config, messages, language, fetchImpl = fetch, signal = null }) {
  const tr = aiTranslator(language);
  signal?.throwIfAborted();
  // 保存的消息用 text 字段，按实际会发送的内容计数，前后两个数字才可比。
  const historyTokens = list => estimateMessagesTokens(list.map(message => ({ role: message.role, content: historyContent(message, Infinity, 12_000, { tr, includeDetails: false }) })));
  const beforeTokens = historyTokens(messages);
  if (messages.length <= 4) {
    return { ok: true, compacted: false, messages, beforeTokens, afterTokens: beforeTokens, summary: '' };
  }
  const older = messages.slice(0, -4);
  const contextWindow = validContextWindow(config?.contextWindow) ? config.contextWindow : DEFAULT_AI_CONFIG.contextWindow;
  const facts = [];
  let omitted = 0;
  const assistantNotes = [];
  const quote = value => value.length > FACT_CHARS ? value.slice(0, FACT_CHARS) + '…' : value;
  for (const message of older) {
    const text = String(message.text ?? message.content ?? '').trim();
    if (message.isSummary) {
      const earlier = splitSummary(text);
      facts.push(...earlier.records);
      omitted += earlier.omitted;
    } else if (message.role === 'user') {
      if (text) facts.push(tr('userPrefix') + quote(text));
    } else if (text) {
      assistantNotes.push(text.split(/(?<=[。！？\n])/u, 1)[0].slice(0, 180));
      const references = fileReferences(text);
      if (references.length) facts.push(tr('filesPrefix') + [...new Set(references)].join(tr('itemSep')));
    }
    const structured = historyContent({ ...message, text: '' }, Infinity, 0, { tr });
    if (structured) facts.push(structured);
  }
  let modelSummary = '';
  if (config?.baseUrl && config?.model) {
    try {
      const { chatUrl } = normalizeBaseUrl(config.baseUrl, tr);
      // 逐级缩短单条记录，直到整份记录放得进模型窗口。
      const summaryBudget = contextWindow - SUMMARY_TOKENS - estimateTokens(tr('compact')) - 64;
      let transcript = [], tokens = Infinity;
      for (const limit of [Infinity, 6000, 3000, 1500, 600, 200]) {
        transcript = older.map(message => ({ role: message.role, content: historyContent(message, limit, Math.min(limit, 12_000), { tr }) }));
        tokens = estimateTokens(JSON.stringify(transcript));
        if (tokens <= summaryBudget) break;
      }
      // 最短的写法仍放不下时，优先交代较近的内容。
      while (tokens > summaryBudget && transcript.length > 1) tokens -= estimateTokens(JSON.stringify(transcript.shift()));
      const content = JSON.stringify(transcript);
      const res = await fetchJson(chatUrl, {
        method: 'POST',
        headers: authHeaders(config.apiKey),
        body: JSON.stringify({
          model: config.model,
          stream: false,
          max_tokens: SUMMARY_TOKENS,
          messages: [
            { role: 'system', content: tr('compact') },
            { role: 'user', content },
          ],
        }),
      }, fetchImpl, { timeoutMs: SUMMARY_TIMEOUT_MS, signal, tr });
      if (res.ok) modelSummary = extractThinkingAndText(res.json?.choices?.[0]?.message?.content).text;
    } catch {
      signal?.throwIfAborted();
      // 模型不可用时，根据原记录生成结构化摘要。
    }
  }
  // 新的总结是读着旧总结写的，旧的不再重复保留。
  const records = [...new Set(facts)].filter(fact => !modelSummary || !notesPrefixes.some(prefix => fact.startsWith(prefix)));
  const notes = modelSummary ? tr('notesPrefix') + modelSummary : [...new Set(assistantNotes)].map(note => tr('assistantPrefix') + note).join('\n');
  // 摘要本身也要给后续对话留出空间。
  const summary = [...fitRecords(records, omitted, Math.floor(contextWindow * 0.25), tr), notes].filter(Boolean).join('\n') || tr('emptyHistory');
  const compacted = [{ role: 'assistant', text: tr('summaryHeader') + '\n' + summary, isSummary: true }, ...messages.slice(-4)];
  return { ok: true, compacted: true, byModel: Boolean(modelSummary), summary, messages: compacted, beforeTokens, afterTokens: historyTokens(compacted) };
}

// 只问原因或含义的提问不应顺手改画布。三种语言各有一套问法和操作动词。
const EXPLAIN = [
  /为什么|为何|啥原因|什么原因|怎么(?:回事|没|不|会|连)|是不是|有没有|干嘛的|做什么|是什么|什么关系|含义|解释|说明一下|分析(?:一下|下)|看一下|帮我看|查一下|如何连接/u,
  /なぜ|どうして|何で|とは何|何ですか|何をして|どういう|どのように|意味|説明して|教えて|解説|調べて|確認して/u,
];
const EXPLAIN_EN = /^(?:please\s+)?(?:why\b|what\s+(?:is|are|does|do)\b|how\s+(?:does|do|is|are)\b|explain\b|describe\b)/i;
const EDIT = [
  /(?:加入|加到|加上|添加到|放进|拉进|推上|画到|画出来|画一下|构图|组图|补齐|补全|补边|补上|补到|补进|补充到|追加到|连上|连起来|连线|连接|修复|修正|修改|修一下|改一下|改好|移除|删除|去掉|剔除|清理|清空|标注|打标|加标签|写标签|移动|挪到|对齐|排布|排版|排列|整理|重排|调整位置|重置|恢复布局|拆分|分组|替换|保存书签|存为书签|新建书签|加变量|加上游|加下游|展开|呈现|展示|导览|检查点)/u,
  /(?:追加|削除|外して|消して|修正|直して|補完|つなげ|接続して|付けて|移動|揃えて|整列|並べ|整理|リセット|分割|グループ化|置き換え|保存|図に(?:して|表示)|配置して)/u,
];
const EDIT_EN = /^(?:(?:please|then|also|and|now|can you|could you)\s+)*(?:add|put|remove|delete|drop|fix|repair|connect|label|tag|annotate|move|align|arrange|tidy|lay\s?out|reset|split|group|replace|save|bookmark|expand|highlight)\b/i;
const NEGATED = /不要|别|无需|不用|しないで|不要です|\b(?:don't|do not|without|no need)\b/iu;
const CLAUSES = /[，,。！？!?；;、\n]|\.\s|(?:然后|顺便|顺手|并且|并(?=把|将|请|帮我))|(?:してから|その後)|\b(?:and|then)\b/iu;

export function readIntent(userText) {
  const asks = text => EXPLAIN.some(pattern => pattern.test(text));
  const explaining = asks(userText) || EXPLAIN_EN.test(userText);
  if (!explaining) return { explaining, hasEditIntent: EDIT.some(pattern => pattern.test(userText)) || EDIT_EN.test(userText) };
  // 一句解释中也可能出现“连接、删除”等动词。混合请求只接受另一条明确的操作指令。
  const hasEditIntent = userText.split(CLAUSES).some(part => {
    const clause = part.trim();
    if (!clause || asks(clause) || NEGATED.test(clause)) return false;
    return (/^(?:请|帮我|给我|直接|把|将|补齐|补全|补上|修复|删除|添加到|呈现)/u.test(clause) && EDIT[0].test(clause)) ||
      (EDIT[1].test(clause) && /(?:て|ください|お願い|たい|する)/u.test(clause)) || EDIT_EN.test(clause);
  });
  return { explaining, hasEditIntent };
}

// 按分句识别创建和保存请求，避免把“不要拆成新的书签”中的“拆成”当作授权。
function affirmativeCanvasClauses(text) {
  const negative = /(?:不(?!同)|(?<!分)别|无需|禁止|勿|しない|せず|しなく|せぬ|ません)|\b(?:never|not|no|don['’]t|without)\b/iu;
  return text.split(/[，,。！？!?；;、\n]|\.\s|(?:然后|而是|但是)|\b(?:but|then)\b/iu)
    .map(s => s.trim()).filter(s => s && !negative.test(s));
}

export function requestsBookmarkUpdate(text) {
  return affirmativeCanvasClauses(text).some(s =>
    !/(?:怎么|如何|为什么|是否|説明|なぜ|\b(?:how|why|whether)\b)/iu.test(s) &&
    /(?:保存|更新|覆盖)(?:到|至|一下)?(?:当前|这张|这个|原有|原来的|原)?的?书签|(?:^|并|后|再)保存(?:一下)?$|(?:ブックマークを?(?:保存|更新|上書き)|上書き保存)|\b(?:save|update|overwrite)\s+(?:(?:the|this|current|active) )*bookmark\b|\bsave$/iu.test(s));
}

/** 判断本轮要编辑哪张图。只取用户这次的要求，不能复用上一轮创建分组时的意图。 */
export function canvasEditIntent(text, page) {
  const positive = affirmativeCanvasClauses(text).join('\n');
  if (/(?:新建|创建(?:新)?书签|另存|另建|另画|单独画|再画一|保存为|存为书签|拆成|拆分|分成|分别画|替换画布|重新生成|从头画)|(?:新規|別名で保存|分割して)|\b(?:create|new (?:bookmark|canvas|diagram)|save as|split|replace)\b/iu.test(positive)) return 'new';
  const add = /(?:加入|加到|加上|添加|追加|放进|补到|补进|补上|补齐|补全|补充|加变量|加上游|加下游|再加|漏了|少了|漏掉|足して|加えて|補完)|\b(?:add|append|include|missing|extend)\b/iu.test(text);
  if (!add) return;
  const here = /(?:当前|这张|本图|原图|现在的|这一张|今の|現在の|この図)|\b(?:this|current|open) (?:canvas|diagram|graph|bookmark)\b/iu.test(text);
  if (!here && /(?:其中一[个张]|哪一?张图|其中某|某一?张图|いずれかの図|one of (?:these|the) (?:graphs|diagrams|bookmarks))/iu.test(text)) return 'choose';
  if ((page?.roots?.length || page?.activeBookmark || page?.vars?.length) &&
      (here || page.activeBookmark || /漏了|少了|漏掉|再加|继续(?:添|加|补)|追加|补上|补齐|补全|补进|補完|\b(?:append|missing|also add)\b/iu.test(text))) return 'current';
}

const NARRATION_CHARS = 200;
const MAX_PARALLEL_TOOLS = 6;
// 一步里执行的调用数，超出的逐个写明没有执行；列出的数量另有上限，防止失控的模型占满窗口。
const MAX_CALLS_PER_STEP = 16;
const MAX_LISTED_CALLS = 64;
/** 参数读不懂、超出数量或只是举例的调用不执行，只回一条说明。 */
const isRunnable = call => call.invalid === undefined && !call.skipped && !call.example;
const isIndependent = call => !isRunnable(call) || canRunTogether(call);
/** 互不影响的查询可以同时执行；提问、子调查和视觉动作仍按顺序独占。 */
function canRunTogether({ name, arguments: args }) {
  return SUBAGENT_READONLY_TOOLS.has(name) || (name === 'manage_bookmarks' && args?.action === 'list') ||
    (name === 'arrange_canvas' && args?.action === 'inspect');
}

const sortedJson = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item);

const READS_FILES = new Set(['read_source', 'read_function', 'inspect_build_config']);

const isProvisional = output => Boolean(output?.preliminary || output?.variablesPending || output?.varAccessPending ||
  output?.items?.some?.(isProvisional));

/** 查询可能正在等变量分析，取消时立即返回，不等它结束。 */
function abandonOnAbort(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

/** 结果太长、送给模型时被截断。源码里的引号在 JSON 中带转义，不会误判。 */
const TRUNCATED = '"truncated":true';
const wasClipped = (output, text) => text.includes(TRUNCATED) && !JSON.stringify(output)?.includes(TRUNCATED);

/** 按原顺序交回结果，同时最多运行 limit 个。返回的承诺不会拒绝。 */
function startLimited(items, limit, run) {
  const slots = [];
  return items.map((item, index) => {
    const started = (index < limit ? Promise.resolve() : slots[index - limit]).then(() => run(item));
    slots.push(started.then(() => {}));
    return started;
  });
}

/** 运行直连模型的工具调用闭环，支持自动从标准 tools 平滑降级到旧版纯对话模式。 */
export async function runAiAgent(options) {
  const toolLog = [];
  const onEvent = event => { if (!options.signal?.aborted) options.onEvent?.(event); };
  // 工具写入可以先于错误或取消发生。收尾只运行一次，已断开的流不再发布事件。
  let finalization;
  const finalize = (interrupted = false) => finalization ??= Promise.resolve().then(() => options.beforeDone?.({ toolLog, onEvent, interrupted }));
  try {
    return await runTurn({ ...options, onEvent }, toolLog, finalize);
  } catch (error) {
    await finalize(true);
    // 事件流里的报错也可能把密钥原样带回来。
    const key = options.config?.apiKey;
    if (key && error?.message?.includes(key)) throw new Error(scrubSecret(error.message, key));
    throw error;
  }
}

async function runTurn({
  config,
  prompt,
  images = [],
  attachments = [],
  history = [],
  context = {},
  executeTool,
  identify,
  readState = () => [],
  onEvent = () => {},
  fetchImpl = fetch,
  signal = null,
  maxSteps = MAX_AGENT_STEPS,
  allowedTools = null,
  systemPromptOverride = '',
  isSubagent = false,
}, toolLog, finalize) {
  signal?.throwIfAborted();
  const tr = aiTranslator(context.language);
  const { chatUrl } = normalizeBaseUrl(config?.baseUrl, tr);
  if (!chatUrl) throw new Error(tr('noApi'));
  if (!config?.model) throw new Error(tr('noModel'));
  const userText = String(prompt || '').trim();
  if (!userText) throw new Error(tr('noPrompt'));

  // 同一轮对话固定使用启动时的配置，保存的新配置在下次请求生效。
  config = {
    ...config,
    contextWindow: validContextWindow(config.contextWindow) ? config.contextWindow : DEFAULT_AI_CONFIG.contextWindow,
  };
  const toolFilter = allowedTools ?? (isSubagent ? SUBAGENT_READONLY_TOOLS : null);
  const activeToolDefs = resolveAllowedToolDefs(toolFilter, context.language, context.accessMode === 'read');
  // 只读轮次仍受理未列出的写入请求，由执行端说明如何切换到修改模式。
  const activeToolNames = new Set(resolveAllowedToolDefs(toolFilter, context.language).map(t => t.name));
  const role = systemPromptOverride || canvasSystemPrompt(context, tr);
  const rolePrompt = context.accessMode === 'read' ? role + '\n' + tr('turn.readOnlyRole') : role;

  let activeMode = config.toolMode === 'prompt' ? 'prompt' : 'tools';
  const historyBudget = Math.floor(config.contextWindow * 0.65);
  const historyAttachmentChars = Math.min(MAX_CODE_ATTACHMENT_CHARS, Math.floor(historyBudget / 3));
  const cleanHistory = buildModelHistory(history, historyMessageChars(config.contextWindow), historyAttachmentChars, tr);
  let omittedHistory = (Array.isArray(history) ? history : []).reduce((sum, message) => sum + Math.max(0, Math.trunc(Number(message?.omittedBefore)) || 0), 0);
  omittedHistory += trimOldTurns(cleanHistory, 0, cleanHistory.length, estimateMessagesTokens(cleanHistory) - historyBudget,
    cleanHistory.length - historyMessageLimit(config.contextWindow));
  shortenSummary(cleanHistory, estimateMessagesTokens(cleanHistory) - historyBudget, tr);
  const { explaining, hasEditIntent } = readIntent(userText);
  const hasProblemReport = /(?:有点问题|有问题|不对|错了|漏了|少了|缺了|没连上|没加上|乱了|重了|重叠|挤在一起)/u.test(userText);
  const readOnlyQuestion = context.readOnly === true || (explaining && !hasEditIntent);
  const hasSelectionContext = formatUiContextSelections(context.uiContext, tr).selections.length > 0;
  const unanchoredDeictic = !hasSelectionContext &&
    /(?:这个函数|这个变量|这条线|当前这个|上面那个|它(?:为什么|怎么|的|有|没|是|在))/u.test(userText) &&
    !/[A-Za-z_][A-Za-z0-9_]{2,}/u.test(userText);
  const isCanvasWriteTool = (call) =>
    ['add_to_canvas', 'remove_from_canvas', 'apply_labels', 'add_call_edge'].includes(call.name) ||
    (call.name === 'arrange_canvas' && call.arguments?.action !== 'inspect') ||
    (call.name === 'present_logic' && call.arguments?.addToCanvas !== false) ||
    (call.name === 'manage_bookmarks' && call.arguments?.action && call.arguments.action !== 'list');

  let imagesDegraded = false;
  const turnUserText = buildTurnUserText(userText, context.uiContext, attachments, tr);
  const userMessage = {
    role: 'user',
    content: images.length > 0 && !imagesDegraded
      ? [{ type: 'text', text: turnUserText }, ...images.map(img => ({
        type: 'image_url', image_url: { url: typeof img === 'string' ? img : img.dataUrl },
      }))]
      : turnUserText,
  };
  const degradeImages = (res) => {
    if (!images.length || imagesDegraded || ![400, 422].includes(res.status)) return false;
    const error = res.json?.error;
    const detail = [error?.param, error?.message, typeof error === 'string' ? error : null,
      res.json?.message, res.json?.detail].filter(Boolean);
    if (!/image|vision|multimodal|content.*string|expected.*string|unsupported/i.test(detail.length ? JSON.stringify(detail) : res.text)) return false;
    imagesDegraded = true;
    userMessage.content = turnUserText;
    onEvent({ type: 'fallback', text: tr('imageFallback') });
    return true;
  };
  // 历史没有带全时写明条数，模型才不会以为对话从中间开始。
  const systemPrompt = () => buildSystemPrompt(omittedHistory ? rolePrompt + '\n' + tr('historyOmitted', { n: omittedHistory }) : rolePrompt,
    activeMode === 'prompt', activeToolDefs, tr);
  let messages = [{ role: 'system', content: systemPrompt() }, ...cleanHistory, userMessage];
  const allThoughts = [];
  const narration = [];
  const collectedChains = [];
  const seenChainIds = new Set();
  let latestPresentation = null;
  let latestHealthReport = null;
  let switchedToPrompt = false, nativeCalls = false;
  let reasoningDegraded = false;
  let streamMode = 'stream_usage';
  let emptyThinkRetries = 0, overflowRetries = 0;
  let lastMetrics = null;
  const recordMetrics = (m) => { lastMetrics = m; };
  const reasoningPayload = buildReasoningPayload(config.reasoningEffort);
  const maxTokens = config.maxTokens ?? DEFAULT_AI_CONFIG.maxTokens;
  // 输出上限为 0 时由模型决定输出长度，至少留出一个生成 token。
  const inputBudget = config.contextWindow - Math.max(1, maxTokens);
  // 接口报过实际用量后按比例修正估算；只往多里修正，避免超出窗口。
  let tokenScale = 1;
  // 本轮工具结果按执行顺序登记。窗口不够时先把较早的换成摘要，再压缩最近一步。
  const work = [];
  const shrinkWork = (request, excess) => {
    const latest = work.at(-1)?.step;
    const resize = (part, text) => {
      if (text.length >= part.text.length) return;
      const before = messageTokens(part.message);
      part.text = text;
      part.message.content = part.message.render();
      excess -= before - messageTokens(part.message);
    };
    for (const part of work) {
      if (excess <= 0) return;
      if (part.step === latest) break;
      part.dropped = true;
      resize(part, JSON.stringify({ ok: part.ok, omitted: true, digest: part.digest, note: tr('resultDropped') }));
    }
    const last = work.filter(part => part.step === latest);
    for (let round = 0; round < 3 && excess > 0; round++) {
      const chars = last.reduce((sum, part) => sum + part.text.length, 0);
      const keep = 1 - Math.min(0.9, (excess * 1.1) / Math.max(1, last.reduce((sum, part) => sum + tokenWeight(part.text), 0)));
      if (chars < 1200) return;
      for (const part of last) {
        const { length } = part.text;
        resize(part, part.render(Math.max(600, Math.floor(length * keep))));
        // 缩短过的结果不能当作「见上文」，再次查询时按那时的空间重新给出。
        if (part.text.length < length) part.dropped = true;
      }
    }
  };
  const countTokens = request => Math.ceil(estimateMessagesTokens(request.messages, Boolean(request.tools), activeToolDefs) * tokenScale);
  const fitRequest = (request) => {
    const excess = () => (countTokens(request) - inputBudget) / tokenScale;
    if (excess() <= 0) return countTokens(request);
    // 先移除本轮之前的消息，附件全文和已执行工具的调用/返回配对始终保留。
    // 写明省略了几条的那句话也占地方，所以要移到真的放得下为止。
    for (let omitted = 1; omitted && excess() > 0;) {
      omitted = trimOldTurns(request.messages, 1, request.messages.indexOf(userMessage), excess());
      if (!omitted) break;
      omittedHistory += omitted;
      request.messages[0].content = systemPrompt();
    }
    if (excess() > 0) shrinkWork(request, excess());
    if (excess() > 0) shortenSummary(request.messages, excess(), tr);
    return countTokens(request);
  };
  const selectionTokens = estimateTokens(buildTurnUserText('', context.uiContext, [], tr));
  const codeTokens = estimateTokens(formatCodeAttachments(attachments, tr).join('\n'));
  /** 供界面说明窗口被什么占用；各项之和等于本次请求的估算输入。 */
  const describeInput = (request, total) => {
    const turnStart = request.messages.indexOf(userMessage);
    const scaled = value => Math.round(value * tokenScale);
    const parts = {
      system: scaled(messageTokens(request.messages[0]) + (request.tools ? toolSchemaTokens(activeToolDefs) : 0)),
      history: scaled(estimateMessagesTokens(request.messages.slice(1, turnStart))),
      selection: scaled(selectionTokens),
      code: scaled(codeTokens),
      images: imagesDegraded ? 0 : scaled(images.length * IMAGE_TOKENS),
      tools: scaled(estimateMessagesTokens(request.messages.slice(turnStart + 1))),
    };
    return { ...parts, question: Math.max(0, total - Object.values(parts).reduce((sum, value) => sum + value, 0)),
      reserved: Math.max(0, maxTokens), window: config.contextWindow, historyMessages: turnStart - 1 };
  };
  const requestModel = async (body, { onDelta, onChunk, onProgress, timeoutMs } = {}) => {
    for (let attempt = 0; ; attempt++) {
      let started = false, retryAfter = null;
      try {
        const res = await fetchJson(chatUrl, {
          method: 'POST', headers: authHeaders(config.apiKey), body: JSON.stringify(body),
        }, fetchImpl, { signal, tr, ...(timeoutMs && { timeoutMs }),
          ...(onDelta && { readStream: (stream, requestSignal, resetTimeout) => readChatStream(stream, requestSignal,
            (...args) => { started = true; onDelta(...args); }, (...args) => { started = true; onChunk(...args); }, resetTimeout, tr) }),
        });
        if (!RETRY_STATUS.has(res.status) || attempt >= MAX_REQUEST_RETRIES) return res;
        retryAfter = res.retryAfter;
      } catch (error) {
        signal?.throwIfAborted();
        // 已经收到正文后断开时交给界面保留片段并提供重试，不在这里悄悄重来。
        if (started || attempt >= MAX_REQUEST_RETRIES || !TRANSIENT_CODES.has(networkCode(error.cause ?? error))) throw error;
      }
      onEvent({ type: 'status', text: tr('api.retrying', { n: attempt + 1, max: MAX_REQUEST_RETRIES }) });
      await pause(retryDelay(attempt, retryAfter), signal);
    }
  };
  const requestDefaults = {
    model: config.model,
    temperature: config.temperature ?? DEFAULT_AI_CONFIG.temperature,
    ...(maxTokens > 0 ? { max_tokens: maxTokens } : {}),
  };
  // 读过的源码是否全部留在保存的摘录里。只有完整时，界面才能说「提到但没读源码」。
  let keptEvidence = [], readLineCount = 0, readElsewhere = false;
  const noteReads = (name, output) => {
    if (name === 'run_subagent') readElsewhere = true;
    if (!output?.ok || !['read_function', 'read_source'].includes(name)) return;
    for (const item of output.batch ? output.items : [output]) if (typeof item.source === 'string') readLineCount += item.endLine - item.startLine + 1;
  };
  const readsAreComplete = () => !readElsewhere && readLineCount === keptEvidence.reduce((n, item) => n + item.endLine - item.startLine + 1, 0);
  let terminalResult;
  const finish = (...args) => terminalResult ??= finishTurn(...args);
  /** endReason 说明回答不是模型自然写完的：length、filter、steps、context。 */
  async function finishTurn(answer, suggestions = [], question = null, endReason = '') {
    signal?.throwIfAborted();
    const extra = await finalize() || {};
    signal?.throwIfAborted();
    const result = {
      ok: true,
      answer: normalizeLineBreaks(answer).trim(),
      ...(question ? { awaitingUser: true, ...question } : {}),
      ...(narration.length && !question ? { narration } : {}),
      ...(suggestions.length ? { suggestions } : {}),
      ...(collectedChains.length ? { chains: collectedChains.slice(0, 12) } : {}),
      ...(latestPresentation ? { presentation: latestPresentation } : {}),
      ...(latestHealthReport ? { healthReport: latestHealthReport } : {}),
      ...(extra.changeset ? { changeset: extra.changeset } : {}),
      ...(Array.isArray(extra.subagents) && extra.subagents.length ? { subagents: extra.subagents } : {}),
      thinking: allThoughts.join('\n\n'),
      toolLog,
      modeUsed: activeMode,
      ...(endReason ? { endReason } : {}),
      ...(readsAreComplete() ? { readComplete: true } : {}),
      ...(lastMetrics ? { metrics: lastMetrics } : {}),
    };
    onEvent({ type: question ? 'question' : 'done', ...result });
    return result;
  }

  const initialQuestion = context.bookmarkQuestion || context.rangeQuestion;
  if (initialQuestion && !isSubagent && !readOnlyQuestion && activeToolNames.has('ask_user')) {
    return finish(initialQuestion.question, [], initialQuestion);
  }

  // 不少模型每一步都从同一个编号重新开始，界面要按编号找到各自的那一行。
  const stepIds = new Set();
  const uniqueStepId = (id) => {
    let unique = String(id);
    for (let n = 2; stepIds.has(unique); n++) unique = `${id}#${n}`;
    stepIds.add(unique);
    return unique;
  };
  const reads = new Map();
  let readStateSeen = [];
  const switchToPrompt = () => {
    switchedToPrompt = true;
    activeMode = 'prompt';
    // 保留已执行的工具结果并转换为纯对话格式，绝不丢弃历史导致重复执行写工具。
    messages = convertMessagesToPromptMode(messages, systemPrompt(), tr);
    // 工具结果已并入新的对话消息，不再单独压缩。
    work.length = 0;
    reads.clear();
    onEvent({ type: 'fallback', text: tr('fallbackTools') });
  };
  let step = 0;
  for (; step < maxSteps; step++) {
    signal?.throwIfAborted();
    onEvent({ type: 'status', text: step === 0 ? tr('thinking') : tr('integrating', { n: step + 1 }) });
    const reqBody = {
      ...requestDefaults,
      messages,
      ...(reasoningDegraded ? {} : reasoningPayload),
      ...(activeMode === 'tools' && activeToolDefs.length ? { tools: openAiToolsPayload(activeToolDefs), tool_choice: 'auto' } : {}),
      stream: streamMode !== 'sync',
      ...(streamMode === 'stream_usage' ? { stream_options: { include_usage: true } } : {}),
    };

    const inputTokens = fitRequest(reqBody);
    if (inputTokens > inputBudget) {
      const reason = tr('budget', {
        tokens: inputTokens, budget: Math.max(0, inputBudget),
        scope: tr(attachments.length ? 'attachmentScope' : 'inputScope'),
      });
      if (!toolLog.length) throw new Error(reason);
      return await finish(`${reason}\n${tr('logPrefix')}${toolLog.map(tool => tool.summary).join(tr('stepSep'))}`, [], null, 'context');
    }
    const metrics = createMetrics(config, inputTokens, onEvent, recordMetrics, describeInput(reqBody, inputTokens));
    const res = await requestModel(reqBody, {
      onDelta: (channel, delta) => {
        if (channel !== 'tool') onEvent({ type: channel + '_delta', step: step + 1, delta });
      },
      onChunk: metrics.chunk,
    });
    signal?.throwIfAborted();

    if (!res.ok && isContextOverflowError(res.status, res.text)) {
      // 服务端的实际窗口更小：按更高的估算重新裁剪，仍放不下时说明怎样调整。
      if (overflowRetries++ < 2) {
        tokenScale *= 1.35;
        onEvent({ type: 'status', text: tr('api.refit') });
        step--;
        continue;
      }
      throw new Error(tr('api.contextFull', { window: config.contextWindow }));
    }
    if (!res.ok) {
      if ([400, 422].includes(res.status)) {
        const error = res.json?.error;
        const detail = error?.param || error?.message || res.text;
        if (streamMode === 'stream_usage' && /stream_options|include_usage/i.test(detail)) {
          streamMode = 'stream';
          step--;
          continue;
        }
        if (degradeImages(res)) {
          step--;
          continue;
        }
        if (streamMode !== 'sync' && /\bstream(?:ing)?\b/i.test(detail) && !/tools?|reasoning|thinking/i.test(detail)) {
          streamMode = 'sync';
          step--;
          continue;
        }
      }
      if (!reasoningDegraded && Object.keys(reasoningPayload).length > 0 && isReasoningUnsupportedError(res.status, res.text)) {
        reasoningDegraded = true;
        onEvent({ type: 'fallback', text: tr('fallbackReason') });
        step--;
        continue;
      }
      const reason = [res.json?.error?.param, providerMessage(res.json)].filter(Boolean).join(' ') || res.text;
      if (config.toolMode === 'auto' && activeMode === 'tools' && !switchedToPrompt && isToolUnsupportedError(res.status, reason)) {
        switchToPrompt();
        step--;
        continue;
      }
      const rawMsg = providerMessage(res.json) || res.text || `HTTP ${res.status}`;
      const msg = scrubSecret(rawMsg, config.apiKey).slice(0, 260);
      throw Object.assign(new Error([tr('modelError', { code: res.status, msg }), statusHint(res.status, tr)].filter(Boolean).join('\n')),
        { errorCode: 'transport', status: res.status });
    }

    const choice = res.json?.choices?.[0];
    const msg = choice?.message;
    if (!msg) {
      const detail = scrubSecret(providerMessage(res.json), config.apiKey).slice(0, 260);
      throw Object.assign(new Error(detail ? tr('modelError', { code: res.status, msg: detail }) : tr('missingResponse')), { errorCode: 'transport' });
    }
    metrics.finish(res.json);
    const finishReason = choice.finish_reason;
    const promptTokens = res.json.usage?.prompt_tokens;
    if (Number.isFinite(promptTokens)) {
      tokenScale = Math.max(tokenScale, Math.min(1.6, tokenScale * promptTokens / inputTokens));
    }

    const { thinking, text: rawText } = extractThinkingAndText(msg.content ?? '', msg.reasoning_content ?? msg.reasoning ?? msg.thinking ?? '');
    const { text, reply, suggestions, toolText } = readAnswer(rawText);
    if (thinking) {
      allThoughts.push(thinking);
      onEvent({ type: 'thinking', step: step + 1, text: thinking });
    }

    // 解析三种形态的工具调用：标准 tool_calls / 旧版 function_call / 纯文本 <tool_call>
    let calls = [];
    let callStyle = 'none';
    let sentCalls = null;
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      callStyle = 'tool_calls';
      const usedIds = new Set();
      sentCalls = [];
      for (const [idx, tc] of msg.tool_calls.slice(0, MAX_LISTED_CALLS).entries()) {
        const name = tc?.function?.name;
        if (!name) continue;
        let id = typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim() : `call_${step}_${idx}`;
        if (usedIds.has(id)) id = `${id}_${idx}`;
        usedIds.add(id);
        const { text: args, ...parsed } = readToolArguments(tc.function.arguments);
        sentCalls.push({ id, type: tc.type || 'function', function: { name, arguments: args } });
        calls.push({ id, name, ...parsed });
      }
    } else if (msg.function_call?.name) {
      callStyle = 'function_call';
      const { text: args, ...parsed } = readToolArguments(msg.function_call.arguments);
      sentCalls = { name: msg.function_call.name, arguments: args };
      calls = [{ id: `fn_${step}`, name: msg.function_call.name, ...parsed }];
    } else if (activeMode === 'prompt' || (config.toolMode === 'auto' && !nativeCalls)) {
      // 接口接受了标准 tools 却把标签留在正文里，说明它不解析工具调用。此时整条回复都是标签才算调用。
      const parsed = parsePromptToolCalls(toolText, activeToolNames, { whole: activeMode === 'tools' });
      if (parsed.length) {
        const example = activeMode === 'prompt' && hasProseAfterCall(toolText);
        callStyle = 'prompt';
        calls = parsed.slice(0, MAX_LISTED_CALLS).map((c, idx) => ({ id: `prompt_${step}_${idx}`, ...c,
          ...(example && !isReadOnlyAiTool(c.name, c.arguments) && { example }) }));
      }
    }
    nativeCalls ||= sentCalls !== null;
    for (const call of calls.slice(MAX_CALLS_PER_STEP)) call.skipped = true;

    if (finishReason === 'length' || finishReason === 'content_filter') calls = [];
    // 会改画布的调用不凭正文里的标签执行，换成兼容模式按约定格式再要一次。
    if (callStyle === 'prompt' && activeMode === 'tools' && calls.some(call => !isReadOnlyAiTool(call.name, call.arguments))) {
      switchToPrompt();
      continue;
    }
    if (!calls.length) {
      if (finishReason === 'length') {
        return await finish(text || tr('length'), [], null, 'length');
      }
      if (finishReason === 'content_filter') return await finish(text || tr('contentFilter'), [], null, 'filter');
      if (!text && thinking && emptyThinkRetries < 1 && step + 1 < maxSteps) {
        emptyThinkRetries++;
        messages.push(
          { role: 'assistant', content: tr('thinkingPrefix') + thinking.slice(0, 400) },
          { role: 'user', content: tr('retry') },
        );
        continue;
      }
    }

    signal?.throwIfAborted();

    const ask = calls.find(call => call.name === 'ask_user' && isRunnable(call));
    if (!calls.length) {
      return await finish(reply || (thinking
        ? tr('reasonOnly')
        : finishReason === 'tool_calls' || finishReason === 'function_call'
          ? tr('emptyCall')
          : tr('emptyResponse')), suggestions);
    }

    if (ask && !isSubagent && activeToolNames.has('ask_user')) {
      const question = normalizeLineBreaks(String(ask.arguments?.question || text)).trim() || tr('confirm');
      const rawOptions = ask.arguments?.options;
      const parsedOptions = Array.isArray(rawOptions)
        ? rawOptions.map(option => ({
          label: String(option?.label ?? '').trim(),
          description: String(option?.description ?? '').trim(),
        })).filter(option => option.label)
        : [];
      const options = parsedOptions.some(option => KEEP_ALL_LABELS.has(option.label)) ? parsedOptions : parsedOptions.slice(0, 6);
      const allowCustom = ask.arguments?.allowCustom !== false;
      return await finish(question, [], { question, options, allowCustom });
    }

    // 较长的过程说明往往就是用户要的解释，随最终回复一起保留；过渡短句只在执行时显示。
    if ((text.length >= NARRATION_CHARS || calls.some(call => call.example)) && !(callStyle === 'prompt' && !/<tool_call>/i.test(toolText))) {
      narration.push(normalizeLineBreaks(text));
      onEvent({ type: 'narration', step: step + 1, text: narration.at(-1) });
    }
    // 把模型本轮输出加入历史（确保 tool_calls 数量与后续 role:tool 回复一一对应）
    if (callStyle === 'tool_calls' && activeMode === 'tools') {
      messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: sentCalls });
    } else if (callStyle === 'function_call' && activeMode === 'tools') {
      messages.push({ role: 'assistant', content: msg.content ?? null, function_call: sentCalls });
    } else {
      messages.push({ role: 'assistant', content: reply || calls.map(({ name, arguments: args }) =>
        `<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`).join('\n') });
    }

    const promptMessage = callStyle === 'prompt' || activeMode !== 'tools'
      ? { role: 'user', content: '' } : null;
    const promptParts = [];
    if (promptMessage) {
      Object.defineProperty(promptMessage, 'render', { value: () => `${promptParts.map(part =>
        `${tr('toolOutput', { name: part.name })}\n${part.text}`).join('\n\n')}\n${tr('continue')}` });
    }
    const runCall = async (job) => {
      const { call } = job, started = performance.now();
      if (call.skipped) return { ok: false, skipped: true, error: tr('call.skipped', { name: call.name, max: MAX_CALLS_PER_STEP }) };
      if (call.example) return { ok: false, skipped: true, error: tr('call.example', { name: call.name }) };
      if (call.invalid !== undefined) return { ok: false, error: tr('call.badArguments', { name: call.name }), received: call.invalid.slice(0, 300) };
      try {
        if (!activeToolNames.has(call.name)) {
          return { ok: false, error: TOOL_NAME_SET.has(call.name) ? tr('unavailableTool', { name: call.name }) : tr('unknownTool', { name: call.name }) };
        }
        if (!isSubagent && readOnlyQuestion && isCanvasWriteTool(call)) return { ok: false, blocked: true, error: tr('explainBlock'), _step: { errorCode: 'noReason' } };
        if (!isSubagent && (unanchoredDeictic || (hasProblemReport && !hasEditIntent && !hasSelectionContext)) && isCanvasWriteTool(call)) {
          return { ok: false, blocked: true, error: tr('targetBlock'), _step: { errorCode: 'noTarget' } };
        }
        return await executeTool(call.name, call.arguments || {}, { callId: job.stepId, group });
      } catch (err) {
        return { ok: false, thrown: true, error: String(err?.message || err), ...(err?._step && { _step: err._step }) };
      } finally {
        job.ms = Math.round(performance.now() - started);
      }
    };
    const commitResult = (job, output, repeatOf) => {
      const { call } = job;
      // _step 只供界面说明结局，不发给模型。
      const { thrown, _step, ...visible } = output && typeof output === 'object' && !Array.isArray(output) ? output : {};
      let cleanOutput = thrown || _step ? visible : output;
      if (!repeatOf && output && typeof output === 'object' && !Array.isArray(output)) {
        const pushChain = (chain) => {
          if (!chain || typeof chain !== 'object') return;
          const cid = String(chain.id || `${chain.title || ''}:${(chain.steps || []).map(s => s.id).join('->')}`);
          if (seenChainIds.has(cid)) return;
          seenChainIds.add(cid);
          collectedChains.push(chain);
        };
        if (Array.isArray(output.chains)) {
          output.chains.forEach(pushChain);
          if (!isSubagent && output.chains.length) onEvent({ type: 'chains', chains: output.chains });
        }
        if (output.presentation && typeof output.presentation === 'object') {
          latestPresentation = output.presentation;
          if (!isSubagent) onEvent({ type: 'presentation', presentation: output.presentation });
        }
        if (output.healthReport && typeof output.healthReport === 'object') {
          latestHealthReport = output.healthReport;
          if (!isSubagent) onEvent({ type: 'health_report', report: output.healthReport });
        }
        if (output.canvasOverlay && typeof output.canvasOverlay === 'object' && !output.presentation?.steps?.length && !isSubagent) {
          onEvent({ type: 'canvas_overlay', ...output.canvasOverlay });
        }
        if (Array.isArray(output._events)) {
          for (const ev of output._events) {
            if (ev && typeof ev === 'object' && ev.type && !isSubagent) onEvent(ev);
          }
          const { _events, ...rest } = cleanOutput;
          cleanOutput = rest;
        }
      }
      const summary = (repeatOf ? tr('repeatedSummary') : '') + summarizeToolResult(call.name, cleanOutput, tr);
      const digest = summarizeToolDigest(call.name, call.arguments, cleanOutput, tr);
      const blocked = Boolean(cleanOutput?.blocked);
      const access = isReadOnlyAiTool(call.name, call.arguments) ? 'read' : 'edit';
      const target = toolTarget(call.arguments);
      const evidence = repeatOf ? [] : evidenceForTool(call.name, cleanOutput);
      if (!repeatOf) noteReads(call.name, cleanOutput);
      if (evidence.length) keptEvidence = sourceEvidence([...keptEvidence, ...evidence]);

      const layoutBudget = Math.max(12000, Math.min(72000, config.contextWindow * 2));
      const maxChars = call.name === 'arrange_canvas' ? layoutBudget : Math.max(12000, Math.min(40000, Math.floor(config.contextWindow / 4)));
      const hint = tr('more.' + call.name);
      const render = limit => renderToolOutput(call.name, cleanOutput, { maxChars: limit, hint: hint.startsWith('more.') ? tr('more.other') : hint });
      const part = { name: call.name, step, ok: cleanOutput?.ok !== false, digest, render,
        // 原结果仍完整留在上下文时只说明重复，已被压缩的重新给出全文。
        text: repeatOf && !repeatOf.dropped
          ? JSON.stringify({ ok: cleanOutput?.ok !== false, repeated: true, note: tr('repeatedCall', { name: call.name }) }) : render(maxChars) };
      const facts = toolOutcome(call.name, call.arguments, output, { identify, access, clipped: !repeatOf && wasClipped(cleanOutput, part.text) });
      const entry = { callId: job.stepId, group, name: call.name, access, target, ok: cleanOutput?.ok !== false, ...(blocked ? { blocked: true } : {}),
        ...facts, ...(repeatOf ? { repeated: true } : {}), ms: job.ms ?? 0, summary, digest };
      toolLog.push({ ...entry, arguments: call.arguments });
      onEvent({ type: 'tool_end', ...entry, ...(evidence.length ? { evidence } : {}) });
      if (promptMessage) {
        part.message = promptMessage;
        promptParts.push(part);
        promptMessage.content = promptMessage.render();
      } else {
        part.message = callStyle === 'tool_calls'
          ? { role: 'tool', tool_call_id: call.id, name: call.name, content: part.text }
          : { role: 'function', name: call.name, content: part.text };
        Object.defineProperty(part.message, 'render', { value: () => part.text });
        messages.push(part.message);
      }
      work.push(part);
      return part;
    };

    // 同一步模型回复里的调用同属一组，界面据此并列显示。
    const group = step + 1;
    if (promptMessage) messages.push(promptMessage);
    for (let first = 0; first < calls.length;) {
      let last = first + 1;
      if (isIndependent(calls[first])) while (last < calls.length && isIndependent(calls[last])) last++;
      const batch = calls.slice(first, last);
      first = last;
      signal?.throwIfAborted();
      const current = readState();
      if (readStateSeen.length !== current.length || current.some((value, i) => value !== readStateSeen[i])) {
        reads.clear();
        readStateSeen = current;
      }
      const jobs = [], fresh = [];
      for (const call of batch) {
        const stepId = uniqueStepId(call.id);
        onEvent({ type: 'tool_start', callId: stepId, group, at: Date.now(), name: call.name, access: isReadOnlyAiTool(call.name, call.arguments) ? 'read' : 'edit',
          ...describeCall(call.name, call.arguments, identify), arguments: call.arguments, target: toolTarget(call.arguments) });
        // 相同参数的查询在画布和源码未变时只执行一次。
        const key = isRunnable(call) && canRunTogether(call) && activeToolNames.has(call.name) ? call.name + sortedJson(call.arguments) : '';
        const earlier = (key && reads.get(key)) || null;
        // 源码文件可能在两步之间改过。读文件的查询重新执行，内容相同才按重复处理。
        const recheck = Boolean(earlier && earlier.step !== step && READS_FILES.has(call.name));
        const job = { call, stepId, step, key, known: recheck ? null : earlier, earlier };
        if (!job.known) {
          fresh.push(job);
          if (key) reads.set(key, job);
        }
        jobs.push(job);
      }
      signal?.throwIfAborted();
      const outputs = startLimited(fresh, MAX_PARALLEL_TOOLS, runCall);
      fresh.forEach((job, i) => { job.output = outputs[i]; });
      for (const job of jobs) {
        const source = job.known || job;
        const output = await (isIndependent(job.call) ? abandonOnAbort(source.output, signal) : source.output);
        signal?.throwIfAborted();
        // 抛错多为瞬时故障，暂定结果等后台算完会变，再次请求时都重新执行。
        if (source.key && (output?.thrown || isProvisional(output))) reads.delete(source.key);
        const same = job.known || (job.earlier && isDeepStrictEqual(await job.earlier.output, output) ? job.earlier : null);
        const part = commitResult(job, output, same?.part);
        source.part = same?.part && !same.part.dropped ? same.part : part;
      }
      if (batch.some(call => isRunnable(call) && !isReadOnlyAiTool(call.name, call.arguments))) reads.clear();
    }
  }

  signal?.throwIfAborted();
  let answer = '';
  if (toolLog.length > 0) {
    let summaryMessage;
    try {
      const request = {
        ...requestDefaults,
        stream: false,
        ...(reasoningDegraded ? {} : reasoningPayload),
        messages: [...messages, { role: 'user', content: tr('summarize') }],
      };
      let metrics, res;
      do {
        const inputTokens = fitRequest(request);
        if (inputTokens > inputBudget) break;
        metrics = createMetrics(config, inputTokens, onEvent, recordMetrics, describeInput(request, inputTokens));
        res = await requestModel(request, { timeoutMs: SUMMARY_TIMEOUT_MS });
      } while (!res.ok && degradeImages(res));
      if (res?.ok) {
        summaryMessage = res.json?.choices?.[0]?.message;
        metrics.finish(res.json);
      }
    } catch {
      signal?.throwIfAborted();
      // 总结请求失败时使用已记录的工具结果。
    }
    if (summaryMessage) {
      const { thinking, text } = extractThinkingAndText(
        summaryMessage.content ?? '',
        summaryMessage.reasoning_content ?? summaryMessage.reasoning ?? summaryMessage.thinking ?? '',
      );
      if (thinking) {
        allThoughts.push(thinking);
        onEvent({ type: 'thinking', step: step + 1, text: thinking });
      }
      answer = text;
    }
  }
  answer ||= toolLog.length
    ? tr('maxStepsDone', { n: toolLog.length, steps: toolLog.map(t => t.summary).join(tr('stepSep')) })
    : tr('maxSteps');
  const parsed = readAnswer(answer);
  return await finish(parsed.reply, parsed.suggestions, null, 'steps');
}
