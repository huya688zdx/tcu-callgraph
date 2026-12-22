/**
 * 助手界面的拼装方式：只用元素和文本节点。
 * 模型的回答、工程里的名字和路径都从这里进页面，永远不会被当成标记解析。
 */
import { icon } from './ai-icons.js';

/** 这些要写到属性对象上，写成标签属性只影响初始值。 */
const PROPERTIES = new Set(['value', 'checked', 'disabled', 'hidden']);

const usable = kid => kid != null && kid !== false && kid !== '';

/**
 * h('button.sym.pl', { type: 'button', onclick: open }, 图标, '文字', [更多子节点])
 * 标签名后面的点号是类名；值为空或 false 的属性和子节点跳过。
 */
export function h(tag, attrs, ...kids) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') classes.push(value);
    else if (PROPERTIES.has(key)) el[key] = value;
    // 地址来自模型，只放行网页；javascript: 之类一律不成为链接。
    else if (key === 'href') { if (/^https?:\/\//i.test(value)) el.setAttribute(key, value); }
    else el.setAttribute(key, value === true ? '' : value);
  }
  if (classes.length) el.className = classes.join(' ');
  el.append(...kids.flat(Infinity).filter(usable));
  return el;
}

/** 整体换内容，空值跳过。 */
export function put(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter(usable));
  return el;
}

/** 只有图标的按钮：名称同时用作提示和读屏文字。 */
export const iconButton = (name, label, onclick, attrs = {}) =>
  h('button.ib', { type: 'button', title: label, 'aria-label': label, onclick, ...attrs }, icon(name));
