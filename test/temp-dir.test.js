import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { compareGitProject } from '../src/core/git-compare.js';
import { buildIndex } from '../src/core/index.js';
import { detectClang } from '../src/core/parsers/clang-parser.js';
import { removeTempDir } from '../src/core/temp-dir.js';

/** 模拟 Windows 上文件仍被占用：目录名含 mark 的删除一律被拒，release 之后恢复正常。 */
function refuseDeleting(t, mark) {
  const { rm } = fsp, refused = [];
  const replace = fn => { fsp.rm = fn; syncBuiltinESMExports(); };
  const release = () => replace(rm);
  replace(async (dir, options) => {
    if (!String(dir).includes(mark)) return rm(dir, options);
    refused.push(String(dir));
    throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${dir}'`), { code: 'EPERM' });
  });
  t.mock.method(console, 'warn', () => {});
  t.after(release);
  return { refused, release };
}

const tempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  return dir;
};

const gone = async dir => {
  for (let i = 0; i < 100 && fs.existsSync(dir); i++) await new Promise(resolve => setTimeout(resolve, 20));
  return !fs.existsSync(dir);
};

test('临时目录删不掉时不报错，下次清理时补删', async t => {
  const { release } = refuseDeleting(t, 'cg-stuck-');
  const stuck = tempDir(t, 'cg-stuck-'), next = tempDir(t, 'cg-next-');
  fs.writeFileSync(path.join(stuck, 'a.c'), 'int a;');
  await removeTempDir(stuck);
  await removeTempDir(stuck);
  assert.equal(fs.existsSync(stuck), true);
  assert.equal(console.warn.mock.callCount(), 1, '同一个目录只提示一次');
  release();
  await removeTempDir(next);
  assert.equal(fs.existsSync(next), false);
  assert.equal(await gone(stuck), true);
});

test('比较用的临时目录删不掉时，比较结果照常返回', async t => {
  const root = tempDir(t, 'cg-git-kept-');
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { windowsHide: true });
  const file = path.join(root, 'control.c'), source = 'int speed;\nvoid update(void) { speed = 1; }\n';
  fs.writeFileSync(file, source);
  git('init', '--quiet'); git('add', '-A'); git('commit', '--quiet', '-m', 'first');
  fs.writeFileSync(file, source.replace('1', '2'));
  const { refused, release } = refuseDeleting(t, 'callgraph-git-');
  const { git: info } = await compareGitProject(root);
  assert.deepEqual(info.importFacts.directIds, ['control.c::update']);
  assert.equal(refused.length, 1);
  release();
  await removeTempDir(tempDir(t, 'cg-next-'));
  assert.equal(await gone(refused[0]), true, '工程源码不留在临时目录里');
});

test('Clang 解析的临时目录删不掉时，解析结果照常返回，也不影响后面的编译单元', async t => {
  if (!detectClang().ok) return t.skip('没有 Clang');
  const root = tempDir(t, 'cg-clang-kept-');
  for (const name of ['a', 'b']) fs.writeFileSync(path.join(root, name + '.c'), `#include "${name}.h"\nvoid ${name}(void) {}\n`);
  for (const name of ['a', 'b']) fs.writeFileSync(path.join(root, name + '.h'), `void ${name}(void);\n`);
  const { rmSync } = fs;
  t.after(() => { fs.rmSync = rmSync; syncBuiltinESMExports(); });
  fs.rmSync = (target, options) => {
    if (/callgraph-(deps|clang)-/.test(String(target))) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return rmSync(target, options);
  };
  const { refused, release } = refuseDeleting(t, 'callgraph-deps-');
  const model = await buildIndex(root, { parserId: 'clang-ast' });
  assert.deepEqual(model.functions.filter(f => !f.external).map(f => f.id).sort(), ['a.c::a', 'b.c::b']);
  assert.deepEqual(model.warnings, []);
  assert.equal(refused.length, 1);
  release();
  await removeTempDir(tempDir(t, 'cg-next-'));
  assert.equal(await gone(refused[0]), true);
});
