// 多群空间与待办清单 JSON 持久化（原子写入，零外部依赖）
import fs from 'node:fs/promises';
import path from 'node:path';

export function createDefaultStore(now = Date.now()) {
  return {
    version: 2,
    activeGroupId: 'default',
    groups: [
      {
        id: 'default',
        name: '默认群聊',
        tag: '班级群',
        rawChat: '',
        createdAt: now,
        updatedAt: now
      }
    ],
    items: [],
    importedAt: null
  };
}

function sanitizeGroup(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().slice(0, 48);
  const name = String(raw.name || '').trim().slice(0, 40);
  if (!id || !name) return null;
  return {
    id,
    name,
    tag: String(raw.tag || '群聊').trim().slice(0, 20) || '群聊',
    rawChat: typeof raw.rawChat === 'string' ? raw.rawChat.slice(0, 60000) : '',
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now
  };
}

export function normalizeStore(raw) {
  const now = Date.now();
  const base = createDefaultStore(now);
  if (!raw || typeof raw !== 'object') return base;

  const groups = [];
  const groupIds = new Set();
  if (Array.isArray(raw.groups)) {
    for (const g of raw.groups.slice(0, 50)) {
      const clean = sanitizeGroup(g, now);
      if (clean && !groupIds.has(clean.id)) {
        groupIds.add(clean.id);
        groups.push(clean);
      }
    }
  }
  if (!groups.length) {
    groups.push(base.groups[0]);
    groupIds.add('default');
  }

  const activeGroupId =
    raw.activeGroupId === 'all' || groupIds.has(raw.activeGroupId)
      ? raw.activeGroupId
      : groups[0].id;

  const items = Array.isArray(raw.items)
    ? raw.items
      .filter((it) => it && typeof it === 'object' && typeof it.text === 'string' && it.text.trim())
      .slice(0, 2000)
      .map((it) => ({
        ...it,
        groupId: it.groupId && groupIds.has(it.groupId) ? it.groupId : groups[0].id
      }))
    : [];

  return {
    version: 2,
    activeGroupId,
    groups,
    items,
    importedAt: typeof raw.importedAt === 'number' && Number.isFinite(raw.importedAt) ? raw.importedAt : null
  };
}

export function createStorage(dataFile) {
  let writeQueue = Promise.resolve();

  async function read() {
    try {
      const raw = await fs.readFile(dataFile, 'utf8');
      return normalizeStore(JSON.parse(raw));
    } catch (e) {
      if (e && e.code === 'ENOENT') return createDefaultStore();
      return createDefaultStore();
    }
  }

  async function write(payload) {
    const clean = normalizeStore(payload);
    writeQueue = writeQueue.then(async () => {
      await fs.mkdir(path.dirname(dataFile), { recursive: true });
      const tmp = dataFile + '.' + process.pid + '.' + Date.now() + '.tmp';
      await fs.writeFile(tmp, JSON.stringify(clean, null, 2), 'utf8');
      await fs.rename(tmp, dataFile);
    });
    await writeQueue;
    return clean;
  }

  return { read, write, dataFile };
}
