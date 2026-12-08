// 多群空间与待办清单 JSON 持久化（串行事务锁 + 原子写入 + 队列错误自恢复，零外部依赖）
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createDefaultStore, normalizeStoreData } from '../src/rules/normalizer.js';

export { createDefaultStore };

export function normalizeStore(raw) {
  return normalizeStoreData(raw);
}

async function renameWithRetry(src, dest, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      const transient = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
      if (!transient || attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
}

export function createStorage(dataFile) {
  let queue = Promise.resolve();

  function enqueue(fn) {
    const task = queue.then(fn, fn);
    // 防止单次写入失败永久毒化后续队列
    queue = task.catch(() => {});
    return task;
  }

  async function readUnsafe() {
    try {
      const raw = await fs.readFile(dataFile, 'utf8');
      return normalizeStore(JSON.parse(raw));
    } catch (e) {
      if (e && e.code === 'ENOENT') return createDefaultStore();
      console.warn('[storage] 读取或解析存储文件失败，已回退为空空间:', dataFile, e?.message || e);
      return createDefaultStore();
    }
  }

  async function writeFileAtomic(clean) {
    await fs.mkdir(path.dirname(dataFile), { recursive: true });
    const suffix = crypto.randomBytes(4).toString('hex');
    const tmp = `${dataFile}.${process.pid}.${Date.now()}.${suffix}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(clean, null, 2), 'utf8');
      await renameWithRetry(tmp, dataFile);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async function read() {
    return readUnsafe();
  }

  async function write(payload) {
    return enqueue(async () => {
      const current = await readUnsafe();
      const now = Date.now();
      const nextRev = Math.max(current.revision || 0, Number.isInteger(payload?.revision) ? payload.revision : 0) + 1;
      const clean = normalizeStore({
        ...payload,
        revision: nextRev,
        updatedAt: now
      });
      await writeFileAtomic(clean);
      return clean;
    });
  }

  /**
   * 串行读-改-写事务：防止 /api/ingest、/api/mcp 与 PUT /api/workspaces 并发丢更新。
   * mutator(currentStore) 返回要落盘的新 store 对象（若返回 null/undefined 则不写盘）。
   */
  async function update(mutator) {
    return enqueue(async () => {
      const current = await readUnsafe();
      const draft = await mutator(current);
      if (!draft) return current;
      const now = Date.now();
      const clean = normalizeStore({
        ...draft,
        revision: (current.revision || 0) + 1,
        updatedAt: now
      });
      await writeFileAtomic(clean);
      return clean;
    });
  }

  async function flush() {
    return enqueue(async () => {});
  }

  return { read, write, update, flush, dataFile };
}
