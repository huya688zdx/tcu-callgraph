/**
 * 点击性能与零视觉回归自动化测试
 * 1. 纯单元测试：NearGrid.query 单格/跨格等价性、Layer.blit 9 参数裁剪几何等价性
 * 2. 无头 Chromium 端到端测试：1,800 全局变量下点击空白/节点无卡顿、搜索与滚动按需加载完整准确
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { labelObstacles } from '../src/core/labels.js';
import { Layer } from '../web/lib/layer-cache.js';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GEN_TCU = path.join(HERE, '..', 'scripts', 'gen-tcu.mjs');
const hasChrome = (() => {
  try { return Boolean(resolveChromePath()); } catch { return false; }
})();

test('NearGrid.query 单格快路径与跨格查询结果及登记顺序严格一致', () => {
  const nodes = [
    { id: 'a', x: 10, y: 10, w: 40, h: 20 },
    { id: 'b', x: 30, y: 20, w: 40, h: 20 },
    { id: 'c', x: 100, y: 100, w: 60, h: 60 }, // 跨越 128 边界
    { id: 'd', x: 200, y: 20, w: 30, h: 20 },
    { id: 'e', x: 20, y: 25, w: 15, h: 15 },
  ];
  const index = labelObstacles({ nodes, edges: [] }, []);

  // 单格查询（查询范围落在 (0,0) 格内；c 起点在 (100,100) 也跨越进 (0,0) 格）
  const single = index.nodes.query({ x: 12, y: 12, w: 10, h: 10 }, 2);
  assert.deepEqual(single.map((n) => n.id), ['a', 'b', 'c', 'e']);

  // 单格查询（(1,1) 格仅包含跨越进来的 c）
  const multi = index.nodes.query({ x: 135, y: 135, w: 20, h: 20 }, 0);
  assert.deepEqual(multi.map((n) => n.id), ['c']);

  // 跨多格且含 c 去重与登记顺序
  const wide = index.nodes.query({ x: 10, y: 10, w: 180, h: 140 }, 10);
  assert.deepEqual(wide.map((n) => n.id), ['a', 'b', 'c', 'd', 'e']);

  // 空格查询
  const empty = index.nodes.query({ x: 1000, y: 1000, w: 10, h: 10 }, 0);
  assert.deepEqual(empty, []);
});

test('Layer.blit 9 参数视口裁剪矩形与全图偏移几何等价', () => {
  const calls = [];
  const srcCanvas = { width: 600, height: 400, getContext: () => ({}) };
  const dstCanvas = { width: 500, height: 300 };
  const ctx = {
    canvas: dstCanvas,
    drawImage: (...args) => calls.push(args),
  };

  const layer = new Layer(srcCanvas, []);
  layer.x = 120;
  layer.y = 80;
  layer.blit(ctx, 20, 30); // dx0=-100, dy0=-50 -> 交集 [0,0,500,300]

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [srcCanvas, 100, 50, 500, 300, 0, 0, 500, 300]);

  // 部分重叠（左上留空）
  calls.length = 0;
  layer.blit(ctx, 220, 180); // dx0=100, dy0=100 -> 交集 [100,100,500,300]
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [srcCanvas, 0, 0, 400, 200, 100, 100, 400, 200]);

  // 完全无交集跳过绘制
  calls.length = 0;
  layer.blit(ctx, 700, 100);
  assert.equal(calls.length, 0);

  // 空位图跳过绘制
  srcCanvas.width = 0;
  layer.blit(ctx, 20, 30);
  assert.equal(calls.length, 0);
});

test('1800 全局变量合成工程：点击空白/节点无长任务且搜索与滚动按需加载完整准确', { skip: !hasChrome }, async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-click-perf-test-'));
  const srcDir = path.join(workDir, 'src');
  let server = null;
  let cdp = null;
  t.after(async () => {
    if (cdp) await cdp.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 忽略清理错误 */ }
  });

  execFileSync(process.execPath, [
    GEN_TCU, srcDir, '--modules', '20', '--files', '6', '--fns', '8', '--vehicles', '1', '--seed', '1',
  ], { stdio: 'ignore' });

  // 注入 1,800 个全局变量并接入 Task_10ms
  const bigSigLines = ['#include "lib.h"', ''];
  for (let i = 0; i < 1800; i++) {
    bigSigLines.push(`s32 g_Sig_${String(i).padStart(4, '0')} = 0;`);
  }
  bigSigLines.push('', 'void BigSig_Touch(void)', '{', '    s32 acc = 0;');
  for (let i = 0; i < 20; i++) {
    const nm = `g_Sig_${String(i).padStart(4, '0')}`;
    bigSigLines.push(`    acc += ${nm};`, `    ${nm} = acc + ${i};`);
  }
  bigSigLines.push('}', '');
  fs.writeFileSync(path.join(srcDir, 'common/app/big_signals.c'), bigSigLines.join('\n'));

  const osTaskPath = path.join(srcDir, 'common/os/os_task.c');
  let osTask = fs.readFileSync(osTaskPath, 'utf8');
  osTask = osTask.replace('void Veh_Main(void);', 'void Veh_Main(void);\nextern void BigSig_Touch(void);');
  osTask = osTask.replace('void Task_10ms(void)\n{', 'void Task_10ms(void)\n{\n    BigSig_Touch();');
  fs.writeFileSync(osTaskPath, osTask);

  server = await launchServer({ target: srcDir, timeoutMs: 60000 });
  cdp = await launchCdp({ url: `${server.baseUrl}/`, width: 1400, height: 950, timeoutMs: 60000 });
  await cdp.waitFor('!!(window.__cg && window.__cg.view)', { timeoutMs: 60000 });

  await cdp.evaluate(`(async () => {
    const { hooks } = await import('/lib/hooks.js');
    await hooks.loadView(['common/os/os_task.c::main'], { up: 0, down: 3, nav: false, fitOnLoad: true });
  })()`);
  await cdp.waitFor('window.__cg.view.nodes.length > 20', { timeoutMs: 30000 });

  // 触发并等待变量表加载完成
  await cdp.evaluate(`(async () => {
    const { loadVars } = await import('/lib/panels.js');
    await loadVars();
  })()`);
  await cdp.waitFor('!!document.querySelector("#vars .vars-cnt")', { timeoutMs: 30000 });

  // 确认总计数完整显示 >= 1800 个全局变量
  const initialVars = await cdp.evaluate(`(() => ({
    cntText: document.querySelector('#vars .vars-cnt')?.textContent || '',
    rowCount: document.querySelectorAll('#vars .var-row').length,
    nodeCount: window.__cg.view.nodes.length,
    edgeCount: window.__cg.view.edges.length,
  }))()`);
  const totalInScope = Number((initialVars.cntText.split('/')[1] || '0').trim());
  assert.ok(totalInScope >= 1800, `期望变量总数 >= 1800，实际为 ${initialVars.cntText}`);
  assert.ok(initialVars.rowCount > 0 && initialVars.rowCount <= 80, `超长列表应首屏按需渲染，实际行数 ${initialVars.rowCount}`);

  // 调整视角到可见节点，记录点击空白与节点期间的长任务及 handler 耗时
  const targets = await cdp.evaluate(`(async () => {
    const { cam } = await import('/lib/state.js');
    const { draw } = await import('/lib/render.js');
    const v = window.__cg.view;
    const r = document.getElementById('cv').getBoundingClientRect();
    const first = v.nodes[0];
    cam.k = 0.65;
    cam.x = r.width * 0.2 - first.x * cam.k;
    cam.y = r.height * 0.2 - first.y * cam.k;
    draw({ cameraOnly: true });
    await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    const inRect = (x, y) => x >= r.left + 8 && x <= r.right - 8 && y >= r.top + 8 && y <= r.bottom - 26;
    const nodes = [];
    for (const n of v.nodes) {
      const x = r.left + cam.x + (n.x + n.w / 2) * cam.k;
      const y = r.top + cam.y + (n.y + n.h / 2) * cam.k;
      if (inRect(x, y)) nodes.push({ x, y });
      if (nodes.length >= 15) break;
    }
    return { nodes, blank: { x: r.left + 10, y: r.top + 10 } };
  })()`);
  assert.ok(targets.nodes.length >= 5, '视口内至少应有 5 个可点击节点');

  await cdp.evaluate(`(() => {
    window.__testLT = [];
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__testLT.push(e.duration);
    });
    po.observe({ type: 'longtask', buffered: false });
    window.__testMaxHandler = 0;
    window.__testT0 = null;
    window.addEventListener('pointerup', () => {
      if (window.__testT0 != null) {
        const dt = performance.now() - window.__testT0;
        if (dt > window.__testMaxHandler) window.__testMaxHandler = dt;
      }
    }, false);
  })()`);

  const clickAt = async (pt) => {
    await cdp.evaluate('window.__testT0 = performance.now()');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await cdp.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  };

  for (let i = 0; i < 15; i++) {
    await clickAt(targets.nodes[i % targets.nodes.length]);
    if (i < 10) await clickAt(targets.blank);
  }
  const perfStats = await cdp.evaluate(`({
    longTasks: window.__testLT,
    maxHandlerMs: Math.round(window.__testMaxHandler * 100) / 100,
    nodeCount: window.__cg.view.nodes.length,
    edgeCount: window.__cg.view.edges.length,
  })`);
  assert.equal(perfStats.nodeCount, initialVars.nodeCount, '点击前后节点数量保持不变');
  assert.equal(perfStats.edgeCount, initialVars.edgeCount, '点击前后连线数量保持不变');
  assert.ok(perfStats.maxHandlerMs < 50, `最慢单次 handler 应 < 50ms，实际 ${perfStats.maxHandlerMs}ms`);
  assert.equal(perfStats.longTasks.length, 0, `不应出现 >50ms 长任务，实际: ${JSON.stringify(perfStats.longTasks)}`);

  // 验证滚动按需追加后续 .var-row
  await clickAt(targets.blank);
  const beforeScroll = await cdp.evaluate(`document.querySelectorAll('#vars .var-row').length`);
  await cdp.evaluate(`(() => {
    const s = document.querySelector('#vars .vars-list');
    s.scrollTop = s.scrollHeight;
    s.dispatchEvent(new Event('scroll'));
  })()`);
  await cdp.waitFor(`document.querySelectorAll('#vars .var-row').length > ${beforeScroll}`, { timeoutMs: 5000 });

  // 验证搜索第 1,800 个变量 g_Sig_1799 仍可立即定位
  await cdp.evaluate(`(() => {
    const input = document.querySelector('#varFilter');
    input.value = 'g_Sig_1799';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await cdp.waitFor(`document.querySelector('#vars .var-row')?.dataset.id?.includes('g_Sig_1799')`, { timeoutMs: 5000 });
});
