import test from 'node:test';
import assert from 'node:assert/strict';
import { demo, open } from './fixtures/canvas-page.js';

test('比较画布、步骤框、图例、菜单和导出遵守同一套节点与连线配色', async t => {
  const browser = await open(t);
  if (!browser) return;
  const result = await browser.run(`
    const { state, cam, setThemeColor, drawEdge, edgeItems } = T;
    const { drawNodeBody, stepLook } = await import('/lib/paint.js');
    const { buildSVG } = await import('/lib/svg.js');
    const { statusControl } = await import('/lib/change-status.js');
    const nodes = ['existing', 'modified', 'added', 'deleted'].map((change, i) => ({
      id: 'n' + i, name: 'n' + i, change, kind: i === 3 ? 'var' : 'fn', x: 10, y: 10, w: 120, h: 44,
    }));
    const edges = ['existing', 'added', 'deleted'].map((change, i) => ({
      from: 'n0', to: 'n' + (i+1), kind: i === 2 ? 'var' : 'direct', via: '写', change,
      points: [[10, 30], [130, 30]],
    }));
    state.view = { nodes, edges, groups: [], containers: [], comparison: { id: 'test' }, width: 150, height: 70 };
    cam.k = 1;
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const strokes = [], stroke = ctx.stroke.bind(ctx);
    ctx.stroke = (...args) => { strokes.push([ctx.strokeStyle, ctx.getLineDash()]); stroke(...args); };
    const pixel = (x, y) => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3);
    const fills = nodes.map(n => {
      drawNodeBody(ctx, n, 1, { comparing: true });
      // 左侧原有棕色竖条的位置也应显示该节点的底色。
      return pixel(15, 30);
    });
    const borders = strokes.splice(0);
    const step = stepLook(nodes[1]);
    const lines = edges.map(e => {
      ctx.clearRect(0, 0, 150, 70);
      drawEdge(ctx, e, true, false, null, false, false, { role: 'in' });
      return pixel(23, 30);
    });
    const calls = ['possible', 'unknown'].map(levelEvidence => {
      strokes.length = 0;
      drawEdge(ctx, { ...edges[0], kind: 'fnptr', levelEvidence }, true, false);
      return strokes.map(([, dash]) => dash);
    });
    const svg = new DOMParser().parseFromString(buildSVG(), 'image/svg+xml');
    const badge = document.createElement('span');
    document.body.append(badge);
    const badgeColor = role => {
      badge.className = 'compare-badge ' + role;
      return getComputedStyle(badge).backgroundColor;
    };
    const badges = ['existing', 'direct', 'added', 'deleted'].map(badgeColor);
    setThemeColor('fill.modified', '#ABCDEF');
    setThemeColor('edge.var', '#447788');
    const options = (item, edge) => {
      const box = document.createElement('div');
      box.innerHTML = statusControl(item, edge);
      return [...box.querySelectorAll('option:enabled')].map(option => option.value);
    };
    return { fills, borders, step, lines, calls, badges, custom: badgeColor('direct'),
      svgFills: [...svg.querySelectorAll('g[data-id] > rect')].map(r => r.getAttribute('fill')),
      nodeOptions: options(nodes[0], false), edgeOptions: options(edges[0], true),
      varMenu: edgeItems(edges[2]).map(item => item.color) };
  `);
  const hex = ['#CCFFCC', '#FFFF99', '#FFCCFF', '#BFBFBF'];
  const rgb = color => color.slice(1).match(/../g).map(v => parseInt(v, 16));
  assert.deepEqual(result.fills, hex.map(rgb));
  assert.deepEqual(result.svgFills, hex);
  assert.deepEqual(result.badges, hex.map(color => 'rgb(' + rgb(color).join(', ') + ')'));
  assert.equal(result.custom, 'rgb(171, 205, 239)');
  const fnBorder = ['#3a3a36', [5, 3]];
  assert.deepEqual(result.borders, [fnBorder, fnBorder, fnBorder, ['#3a3a36', []]]);
  assert.deepEqual(result.step, { fill: '#FFFF99', border: '#3A3A36', dash: [5, 3] });
  assert.deepEqual(result.lines, ['#2C2C2A', '#D9303E', '#2C2C2A'].map(rgb));
  for (const strokes of result.calls) assert.ok(strokes.length && strokes.every(dash => dash.length === 0));
  assert.deepEqual(result.nodeOptions, ['auto', 'existing', 'modified', 'added', 'deleted']);
  assert.deepEqual(result.edgeOptions, ['auto', 'existing', 'added', 'deleted']);
  assert.deepEqual(result.varMenu, ['#447788', '#D9303E', '#447788']);
});

test('候选调用在点选、缩放、转手动和导出时不加问号，手写问号保留', async t => {
  const browser = await open(t);
  if (!browser) return;
  const { run, page } = browser;
  const at = await run(`${demo}
    Object.assign(T.state.view.edges[0], { levelEvidence: 'possible', levelBack: true });
    T.draw();
    return T.at('a');`);
  const text = () => run("return T.captionPlan().labels.find(x => x.item.edge.to === 'b')?.text");
  assert.equal(await text(), 'コール順1');
  await page.click(...at);
  assert.equal(await text(), 'コール順1');
  await run('T.cam.k = 0.35; T.draw();');
  assert.equal(await text(), '1');
  const result = await run(`
    const { labelText } = await import('/core/labels.js');
    const { buildSVG } = await import('/lib/svg.js');
    T.cam.k = 1;
    const edge = T.state.view.edges[0], manual = T.labels.promoteAutoLabel(edge);
    T.draw();
    const svg = new DOMParser().parseFromString(buildSVG(), 'image/svg+xml');
    const line = svg.querySelector('path[data-evidence="possible"][data-back="true"]');
    return { label: labelText(manual), user: labelText({ text: '? コール順7?' }), stroke: line.getAttribute('stroke'),
      dash: line.getAttribute('stroke-dasharray'), calls: [...svg.querySelectorAll('text')].map(x => x.textContent).filter(s => s.includes('コール')) };`);
  assert.equal(result.label, 'コール順1');
  assert.equal(result.user, '? コール順7?');
  assert.equal(result.stroke, '#2C2C2A');
  assert.equal(result.dash, null);
  assert.deepEqual(result.calls.sort(), ['コール順1', 'コール順2', 'コール順3']);
});
