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

async function readFileWithRetry(filePath, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch (err) {
      const transient = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
      if (!transient || attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
}

export function createStorage(dataFile) {
  let queue = Promise.resolve();
  let lastCorruptSig = '';
  let lastCorruptBackup = '';

  function enqueue(fn) {
    const task = queue.then(fn, fn);
    // 防止单次写入失败永久毒化后续队列
    queue = task.catch(() => {});
    return task;
  }

  async function readUnsafe({ allowCorruptFallback = false } = {}) {
    let raw;
    try {
      raw = await readFileWithRetry(dataFile);
    } catch (e) {
      if (e && e.code === 'ENOENT') return createDefaultStore();
      if (allowCorruptFallback) {
        console.warn('[storage] 读取存储文件失败，临时返回空空间:', dataFile, e?.message || e);
        return createDefaultStore();
      }
      throw e;
    }

    try {
      return normalizeStore(JSON.parse(raw));
    } catch (e) {
      let sig = '';
      try {
        const st = await fs.stat(dataFile);
        sig = `${st.mtimeMs}:${st.size}`;
      } catch { /* ignore */ }
      let backup = lastCorruptBackup;
      if (!sig || sig !== lastCorruptSig || !backup) {
        backup = `${dataFile}.corrupt.${Date.now()}`;
        await fs.copyFile(dataFile, backup).catch(() => {});
        lastCorruptSig = sig || String(Date.now());
        lastCorruptBackup = backup;
        console.warn('[storage] 存储文件 JSON 损坏，已备份至:', backup, e?.message || e);
      }
      if (allowCorruptFallback) return createDefaultStore();
      throw new Error(`存储文件已损坏（已尝试备份至 ${path.basename(backup)}），为防止覆盖历史数据已中止本次写入`);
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
    return enqueue(() => readUnsafe({ allowCorruptFallback: true }));
  }

  async function write(payload) {
    return enqueue(async () => {
      const current = await readUnsafe({ allowCorruptFallback: false });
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
      const current = await readUnsafe({ allowCorruptFallback: false });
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
