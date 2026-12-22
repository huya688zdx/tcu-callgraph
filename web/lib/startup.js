/**
 * 打开工程期间的页面：先显示上次的画布和真实进度，工程就绪后再开始正常加载。
 * 这个模块须最先执行，其他模块加载时发出的请求才会一并等待。
 */
import { t } from '../i18n.js';
import { api, holdRequestsUntil } from './api.js';

const POLL = 120;
const bar = document.getElementById('openingBar');
const text = document.getElementById('openingText');
const meter = document.getElementById('openingMeter');
const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });

let release;
if (bar) holdRequestsUntil(new Promise((resolve) => { release = resolve; }));

let shown = false;
export function showOpening(state, stale) {
  if (!bar) return;
  if (!shown) {
    shown = true;
    bar.hidden = false;
    // 画布上的是旧数据，工程就绪之前只能看不能改。
    document.body.classList.add('opening');
    for (const el of document.querySelectorAll('header, main > *:not(#openingBar)')) el.inert = true;
  }
  const counted = state.phase === 'extract' && state.total > 1;
  text.textContent = [t(counted ? 'opening.files' : `opening.${state.phase}`, state), stale ? t('opening.stale') : ''].filter(Boolean).join(' · ');
  meter.hidden = !counted;
  if (counted) { meter.max = state.total; meter.value = state.done; }
}

export function finishOpening() {
  if (!shown) return;
  shown = false;
  bar.hidden = true;
  document.body.classList.remove('opening');
  for (const el of document.querySelectorAll('header, main > *')) el.inert = false;
}

/**
 * 等工程就绪。已经就绪时只多一次本机往返，不显示任何提示。
 * @param {(state) => boolean} preview 显示上次的画布，返回是否有可显示的内容
 * @returns {Promise<{error?:string, preview:boolean}>}
 */
export async function untilOpened(preview) {
  if (!bar) return { preview: false };
  let first = true, stale = false, failures = 0;
  for (;;) {
    let state;
    try {
      state = await api.startup(first);
      failures = 0;
    } catch {
      // 服务启动失败会直接退出，连不上时给它一点时间，仍然不行就停在说明上。
      if (++failures < 5) { await wait(POLL * 2); continue; }
      state = { error: t('opening.gone') };
    }
    // 旧版服务没有这个接口，它在就绪之前不会监听端口。
    if (state.ready || state.status === 404) {
      release();
      return { preview: stale };
    }
    if (state.error) {
      showOpening({ phase: 'scan' }, false);
      bar.classList.add('failed');
      text.textContent = t('opening.failed', { error: state.error });
      meter.hidden = true;
      return { error: state.error, preview: stale };
    }
    if (first) stale = preview(state);
    first = false;
    showOpening(state, stale);
    await wait(POLL);
  }
}
