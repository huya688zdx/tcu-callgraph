/**
 * 逐文件事实的磁盘缓存。
 *
 * 放在单独的库里：全部可以重新算出来，随时能删；由解析线程自己读写，不占用主库的写锁，
 * 也不会让保存标注的主库变大。事实按块存放，改一个文件只新增一小块并更新清单，不重写其余内容。
 */
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { gunzip, gunzipSync } from 'node:zlib';
import { unpack } from '../pack.js';

const KEEP_SCOPES = 12;

export class FactsCache {
  #db;
  #get;

  constructor(file) {
    try {
      this.#open(file);
    } catch {
      // 损坏或被旧版本占用时重建，内容可以重新算出来。
      this.#db?.close();
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
      this.#open(file);
    }
  }

  #open(file) {
    this.#db = new DatabaseSync(file);
    this.#db.exec('PRAGMA busy_timeout = 2000');
    this.#db.exec('PRAGMA journal_mode = WAL');
    this.#db.exec('PRAGMA synchronous = NORMAL');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS scope (id TEXT PRIMARY KEY, stamp TEXT NOT NULL, used_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS part (scope TEXT NOT NULL, name TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (scope, name));
    `);
    this.#get = this.#db.prepare('SELECT data FROM part WHERE scope = ? AND name = ?');
  }

  /**
   * 清单，解析代码变过则没有。
   * entries：rel → { bytes, mtimeMs, ctimeMs, hash, isHeader, chunk, index }；chunks：块编号 → 块里存了几个文件
   */
  files(scope, stamp) {
    const row = this.#db.prepare('SELECT stamp FROM scope WHERE id = ?').get(scope);
    const list = row?.stamp === stamp && this.read(scope, 'files');
    if (!list) return null;
    return { chunks: list.sizes, entries: new Map(list.rows.map(([rel, bytes, mtimeMs, ctimeMs, hash, isHeader, chunk, index]) =>
      [rel, { rel, bytes, mtimeMs, ctimeMs, hash, isHeader, chunk, index }])) };
  }

  read(scope, name) {
    const row = this.#get.get(scope, name);
    return row ? unpack(gunzipSync(row.data)) : null;
  }

  /** 解压交给线程池同时进行，返回 名字 → 内容。 */
  async readAll(scope, names) {
    const loaded = names.map(async (name) => [name, await promisify(gunzip)(this.#get.get(scope, name).data)]);
    const contents = new Map();
    for (const part of loaded) {
      const [name, bytes] = await part;
      contents.set(name, unpack(bytes));
    }
    return contents;
  }

  /**
   * @param {Map<string,Uint8Array>} parts 新写入的部分
   * @param {Set<string>} keep 仍被清单引用的旧部分，其余删除
   */
  save(scope, stamp, parts, keep) {
    const db = this.#db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const drop = db.prepare('DELETE FROM part WHERE scope = ? AND name = ?');
      for (const { name } of db.prepare('SELECT name FROM part WHERE scope = ?').all(scope)) {
        if (!keep.has(name) && !parts.has(name)) drop.run(scope, name);
      }
      const put = db.prepare('INSERT OR REPLACE INTO part (scope, name, data) VALUES (?, ?, ?)');
      for (const [name, data] of parts) put.run(scope, name, data);
      db.prepare('INSERT OR REPLACE INTO scope (id, stamp, used_at) VALUES (?, ?, ?)').run(scope, stamp, Date.now());
      for (const { id } of db.prepare('SELECT id FROM scope ORDER BY used_at DESC, rowid DESC LIMIT -1 OFFSET ?').all(KEEP_SCOPES)) {
        db.prepare('DELETE FROM part WHERE scope = ?').run(id);
        db.prepare('DELETE FROM scope WHERE id = ?').run(id);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  close() { this.#db.close(); }
}
