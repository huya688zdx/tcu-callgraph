import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadModel } from '../src/core/index.js';
import { projectTasks, taskPeriods } from '../src/core/task-periods.js';

function project(t, source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-idioms-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'a.c'), source);
  return loadModel(root);
}
const tasks = (t, source) => Object.fromEntries(projectTasks(project(t, source)).map(task => [task.name, task.us]));

test('各种 RTOS 的任务注册接口都能找到入口函数', t => {
  const entries = ['rtx', 'threadx', 'rtthread', 'ucos2', 'ucos3', 'cmsis1', 'zephyr', 'posix'];
  const found = tasks(t, `${entries.map(name => `void ${name}(void *p) { }`).join('\n')}
int main(void) {
  os_tsk_create(rtx, 1);
  tx_thread_create(&thread, "t", threadx, 0, stack, 512, 1, 1, TX_NO_TIME_SLICE, TX_AUTO_START);
  rt_thread_init(&thread, "t", rtthread, 0, stack, 512, 1, 10);
  OSTaskCreate(ucos2, 0, &stack[127], 5);
  OSTaskCreate(&tcb, "t", ucos3, 0, 5, stack, 12, 128, 0, 0, 0, 0, &err);
  osThreadDef(worker, cmsis1, osPriorityNormal, 0, 128);
  k_thread_create(&thread, stack, 512, zephyr, 0, 0, 0, 5, 0, K_NO_WAIT);
  pthread_create(&id, 0, posix, 0);
}`);
  assert.deepEqual(Object.keys(found).sort(), entries.sort());
});

test('软件定时器的周期来自创建接口，单次定时器没有周期', t => {
  assert.deepEqual(tasks(t, `#define TX_TIMER_TICKS_PER_SECOND 100
void poll(void *t) { } void once(void *t) { } void tick(unsigned long x) { }
void init(void) {
  xTimerCreate("poll", pdMS_TO_TICKS(20), pdTRUE, 0, poll);
  xTimerCreate("once", pdMS_TO_TICKS(30), pdFALSE, 0, once);
  tx_timer_create(&timer, "tick", tick, 0, 5, 5, TX_AUTO_ACTIVATE);
}`), { poll: 20000, once: null, tick: 50000 });
});

test('循环延时按接口各自的单位换算，tick 频率未知时不猜', t => {
  assert.deepEqual(tasks(t, `#define configTICK_RATE_HZ 200
void a(void) { while (1) { vTaskDelay(2); } }
void b(void) { for (;;) { HAL_Delay(15); } }
void c(void) { while (1) { vTaskDelay(20 / portTICK_RATE_MS); } }
void d(void) { while (1) { tx_thread_sleep(3); } }
void e(void) { while (1) { k_sleep(K_MSEC(40)); } }`),
  { a: 10000, b: 15000, c: 20000, d: null, e: 40000 });
});

test('超级循环里的软件定时给出被调函数的周期，超时判断不算', t => {
  const model = project(t, `#define SLOW_MS 100U
void fast(void) { filter(); } void filter(void) { } void slow(void) { } void fault(void) { }
int main(void) {
  while (1) {
    if (HAL_GetTick() - t10 >= 10) { t10 = HAL_GetTick(); fast(); }
    now = HAL_GetTick();
    if ((uint32_t)(now - ctx.last) >= SLOW_MS) { ctx.last += SLOW_MS; slow(); }
    if (HAL_GetTick() - start > 500) { fault(); }
  }
}`);
  const periods = taskPeriods(model);
  const us = name => (periods.get(`a.c::${name}`) || []).map(c => c.us);
  assert.deepEqual([us('fast'), us('filter'), us('slow'), us('fault')], [[10000], [10000], [100000], []]);
  assert.match(periods.get('a.c::fast')[0].source, /HAL_GetTick/);
});
