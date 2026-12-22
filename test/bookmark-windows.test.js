/** 一个工程开几个窗口：各改各的，刷新、关窗、重启都不丢，也不互相冒充。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fn, openWorkspace } from './fixtures/workspace.js';

const mine = 'shift_top / diag_clear / file', theirs = 'oil_top / adc_poll / file';

test('一个窗口在回看时，另一个窗口的改动照常进时间轴', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const a = await ws.window(), b = await ws.window();
  await b.open('换挡');
  await a.review((await ws.events()).find((e) => e.ctx?.bookmarkName === '油压').id);
  await b.add('diag_clear');
  const [last] = await ws.events();
  assert.equal(last.op, 'view.snapshot');
  assert.equal(last.ctx.bookmarkName, '换挡');
  assert.equal(last.after.view.expansions.length, 1);
});
