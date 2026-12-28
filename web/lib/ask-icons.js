import { CALLER_COLOR, CALLEE_COLOR } from './visual-states.js';
/** 几句话前面的小图。↑ 玫红 = 上游，↓ 蓝 = 下游，和画布、搜索结果、右侧标题用的是同一套；虚线箭头就是图例里的数据流向。 */
const disc = (color, d) => `<svg class="ask-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="7.5" fill="${color}"/><path d="${d}" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const up = disc(CALLER_COLOR, 'M8 12V4.2M4.8 7.2L8 4l3.2 3.2');
const down = disc(CALLEE_COLOR, 'M8 4v7.8M4.8 8.8L8 12l3.2-3.2');

export const ASK_ICONS = {
  in: up,
  out: down,
  writers: up,
  readers: down,
  data: '<svg class="ask-icon" viewBox="0 0 24 12" width="24" height="12" fill="none" stroke="#2C2C2A" aria-hidden="true"><path d="M1 6h20" stroke-width="2" stroke-dasharray="5 3"/><path d="M18 2.5L22.5 6 18 9.5" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  source: '<svg class="ask-icon" viewBox="0 0 16 12" width="16" height="12" fill="none" stroke="#55534B" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 2L1.5 6 5 10M11 2l3.5 4L11 10M9 1.5l-2 9"/></svg>',
};
