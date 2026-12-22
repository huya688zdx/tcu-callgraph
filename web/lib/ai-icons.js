/**
 * 助手界面的图标：同一 16×16 网格、同一线宽、颜色跟随文字，各系统显示一致，放大到 200% 仍清晰。
 * 图标只作辅助。没有文字的按钮由按钮自身提供名称，图标对读屏软件隐藏。
 * 表示结局的一组（dup 到 block）形状各不相同，不看颜色也分得出来。
 */
const SHAPES = {
  fn: 'M11.2 3.4c-1.9-.9-3 0-3.3 1.8L6.7 11.4c-.3 1.6-1.2 2.3-2.9 1.6M5 7h5.6',
  var: 'M8 2.75 13.25 8 8 13.25 2.75 8ZM8 7.4v1.2',
  file: 'M4 2.5h5l3 3v8H4ZM8.75 2.75V5.75h3',
  dir: 'M2.5 4.25h3.75L7.75 6h5.75v6.5h-11Z',
  edge: 'M2.5 8h10.25M9.5 4.75 12.75 8 9.5 11.25',
  pair: 'M3 5.75h9.5M9.75 3 12.5 5.75 9.75 8.5M13 10.25H3.5M6.25 7.5 3.5 10.25 6.25 13',
  flow: 'M2.5 5.5c2.75 0 2.75 5 5.5 5s2.75-5 5.5-5M11.25 3.25 13.5 5.5l-2.25 2.25',
  image: 'M2.5 3.5h11v9h-11ZM5.75 6.75v0M3 11.75l3-3 2.25 2 2-2 3 3',
  text: 'M4 2.5h8v11H4ZM6.25 5.5h3.5M6.25 8h3.5M6.25 10.5h2',
  pin: 'M6 2.5h4M6.75 2.75v3.75L4.5 9h7L9.25 6.5V2.75M8 9v4.5',
  remove: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  add: 'M8 3.5v9M3.5 8h9',
  check: 'M3.25 8.5l3 3 6.5-7',
  chevron: 'M4.5 6.25 8 9.75l3.5-3.5',
  prev: 'M9.75 4.5 6.25 8l3.5 3.5',
  next: 'M6.25 4.5 9.75 8l-3.5 3.5',
  spark: 'M8 2.25c.6 3.4 2.35 5.15 5.75 5.75C10.35 8.6 8.6 10.35 8 13.75 7.4 10.35 5.65 8.6 2.25 8 5.65 7.4 7.4 5.65 8 2.25Z',
  edit: 'M3 13l.75-3 6.9-6.9a1.2 1.2 0 0 1 1.7 0l.55.55a1.2 1.2 0 0 1 0 1.7L6 12.25ZM9.5 4.25l2.25 2.25',
  trash: 'M3 4.5h10M6.25 4.25V2.75h3.5v1.5M4.25 4.75l.6 8.5h6.3l.6-8.5M6.9 7.25v3.5M9.1 7.25v3.5',
  search: 'M7 2.75a4.25 4.25 0 1 0 0 8.5a4.25 4.25 0 1 0 0-8.5ZM10.25 10.25l3 3',
  git: 'M4.75 5.5v5M4.75 2.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3ZM4.75 10.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3ZM11.25 4a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3ZM11.25 7c0 2.25-3 2-5.25 3.75',
  tag: 'M2.75 2.75h5.5l5 5-5.5 5.5-5-5ZM5.5 5.5v0',
  build: 'M9.9 6.1l2.35-2.35M13 5.25A3.25 3.25 0 0 1 8.6 8.3L4.9 12a1.35 1.35 0 0 1-1.9-1.9l3.7-3.7A3.25 3.25 0 0 1 10.75 3',
  clip: 'M11.75 7.25 7.4 11.6a2.5 2.5 0 0 1-3.5-3.5l4.9-4.9a1.65 1.65 0 0 1 2.35 2.35L6.4 10.3a.8.8 0 0 1-1.15-1.15L9 5.4',
  undo: 'M5.75 3.75 3 6.5l2.75 2.75M3.25 6.5H10a3 3 0 0 1 0 6H7',
  play: 'M5.25 3.5 12 8l-6.75 4.5Z',
  compact: 'M8 2v3.75M5.75 3.75 8 6l2.25-2.25M8 14v-3.75M5.75 12.25 8 10l2.25 2.25M3 8h10',
  copy: 'M5.5 5.5h7.5v8H5.5ZM10.5 5.25V2.5H3v8h2.25',
  help: 'M6 6a2 2 0 1 1 2.6 1.9c-.4.15-.6.45-.6.9v.45M8 11.75v0M8 2a6 6 0 1 0 0 12a6 6 0 1 0 0-12Z',
  up: 'M4.5 9.75 8 6.25l3.5 3.5',
  redo: 'M12.5 8a4.5 4.5 0 1 1-1.5-3.35M12.75 2.5v3h-3',
  send: 'M8 13V3.5M4 7.25 8 3.25l4 4',
  stop: 'M4.75 4.75h6.5v6.5h-6.5Z',
  lock: 'M4.25 7.5h7.5v5.5h-7.5ZM5.75 7.5V5.5a2.25 2.25 0 0 1 4.5 0v2',
  list: 'M3 4h10M3 8h10M3 12h6',
  sliders: 'M2.5 5h5.25M11.25 5h2.25M2.5 11h2.25M8.25 11h5.25M9.5 3.25v3.5M6.5 9.25v3.5',
  bookmark: 'M4.5 2.5h7v11L8 10.75 4.5 13.5Z',
  bubble: 'M2.75 3.25h10.5v7.5H7.5L4.75 13v-2.25h-2Z',
  think: 'M5 4.5h7M5 8h7M5 11.5h4M2.75 4.5v0M2.75 8v0M2.75 11.5v0',
  chip: 'M4.5 4.5h7v7h-7ZM6.5 2.5v2M9.5 2.5v2M6.5 11.5v2M9.5 11.5v2M2.5 6.5h2M2.5 9.5h2M11.5 6.5h2M11.5 9.5h2',
  warn: 'M8 2.75 14 13H2ZM8 6.75v2.75M8 11.25v0',
  src: 'M5.5 4 1.75 8l3.75 4M10.5 4l3.75 4-3.75 4',
  ext: 'M6.5 3.5H3.5v9h9v-3M9.25 3H13v3.75M13 3 7.5 8.5',
  arr: 'M2.5 8h9M8.75 5 12 8l-3.25 3',
  go: 'M3.5 3.5v4.25h8.25M9 5l2.75 2.75L9 10.5',
  path: 'M2.5 2.5h4v4h-4ZM9.5 9.5h4v4h-4ZM4.5 6.5v5h5',
  data: 'M8 2.5 11 5.5 8 8.5 5 5.5ZM8 8.5v2.5M8 11H3.5v2.5M8 11h4.5v2.5',
  branch: 'M3 3.5v9h4M3 8h4M9 6.5h4v3H9ZM9 11h4v3H9Z',
  target: 'M8 4.25a3.75 3.75 0 1 0 0 7.5a3.75 3.75 0 1 0 0-7.5ZM8 1.75v3M8 11.25v3M1.75 8h3M11.25 8h3',
  center: 'M2.75 5.5V2.75H5.5M10.5 2.75h2.75V5.5M13.25 10.5v2.75H10.5M5.5 13.25H2.75V10.5M8 6.5v3M6.5 8h3',
  diff: 'M2.5 3h4.5v10H2.5ZM9 3h4.5v10H9ZM4 6h1.5M4 8.5h1.5M10.5 6H12M10.5 10H12',
  large: 'M9.25 3H13v3.75M13 3 9 7M6.75 13H3V9.25M3 13l4-4',
  dup: 'M2.75 5h6.5v6.5h-6.5ZM6.75 5V2.75h6.5v6.5H9.25',
  none: 'M7 2.75a4.25 4.25 0 1 0 0 8.5a4.25 4.25 0 1 0 0-8.5ZM10.25 10.25l3 3M5.25 7h3.5',
  part: 'M8 3a5 5 0 1 0 0 10a5 5 0 1 0 0-10ZM8 3v10',
  some: 'M3 8.5l2 2 3-3.5M10 5.5l3.5 3.5M13.5 5.5 10 9',
  fail: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  block: 'M4.25 7.5h7.5v5.5h-7.5ZM5.75 7.5V5.5a2.25 2.25 0 0 1 4.5 0v2',
};
export const ICON_NAMES = Object.keys(SHAPES);

export function iconMarkup(name) {
  return `<svg class="ai-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false" data-icon="${name}"><path d="${SHAPES[name] || ''}"${name === 'stop' ? ' fill="currentColor"' : ''}/></svg>`;
}

const drawn = new Map();
/** 图形只来自上面的表。同名图标复制第一次画好的，长回答里有几百个也不用反复解析。 */
export function icon(name, small = false) {
  if (!drawn.has(name)) {
    const template = document.createElement('template');
    template.innerHTML = iconMarkup(name);
    drawn.set(name, template.content.firstChild);
  }
  const copy = drawn.get(name).cloneNode(true);
  if (small) copy.classList.add('s');
  return copy;
}

/** 给按钮换上「图标 + 文字」，文字为空时只留图标。 */
export function setIconText(element, name, text = '') {
  const label = document.createElement('span');
  label.textContent = text;
  element.replaceChildren(icon(name), ...(text ? [label] : []));
}

/** 静态标记里的 <i data-ai-icon="名称"></i> 占位由脚本换成图标，翻译只改旁边的文字。 */
export function hydrateIcons(root = document) {
  for (const slot of root.querySelectorAll('i[data-ai-icon]')) slot.replaceWith(icon(slot.dataset.aiIcon));
}
