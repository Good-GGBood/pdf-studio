/* 草稿持久化：IndexedDB 存文档字节 + 编辑状态，刷新/崩溃后可恢复 */
const DB_NAME = 'pdf-studio';
const DB_VER = 1;

let dbp = null;
/** docId -> { bytes, name }，用于跳过没变的文档字节，避免每次全量重写 */
let saved = new Map();

function db() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
        if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs');
      };
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    }).catch((error) => { dbp = null; saved.clear(); throw error; });
  }
  return dbp;
}

/**
 * meta: 可 JSON 化的编辑状态（含 docIds 顺序）
 * docs: [{ id, name, bytes, password }]
 */
export async function saveDraft(meta, docs) {
  const d = await db();
  const changed = docs.filter((x) => {
    const prev = saved.get(x.id);
    return !prev || prev.bytes !== x.bytes || prev.name !== x.name;
  });
  await new Promise((res, rej) => {
    const t = d.transaction(['kv', 'docs'], 'readwrite');
    const kv = t.objectStore('kv');
    const ds = t.objectStore('docs');
    for (const x of changed) ds.put({ name: x.name, bytes: x.bytes, password: x.password || null }, x.id);
    kv.put(meta, 'draft');
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
  for (const x of changed) saved.set(x.id, { bytes: x.bytes, name: x.name });

  // 删掉草稿里已经不存在的文档
  const keep = new Set(meta.docIds || []);
  await new Promise((res) => {
    const t = d.transaction('docs', 'readwrite');
    const s = t.objectStore('docs');
    const r = s.openKeyCursor();
    r.onsuccess = () => {
      const c = r.result;
      if (!c) return;
      if (!keep.has(c.key)) s.delete(c.key);
      c.continue();
    };
    t.oncomplete = () => res();
    t.onerror = () => res();
    t.onabort = () => res();
  });
  for (const id of [...saved.keys()]) if (!keep.has(id)) saved.delete(id);
}

export async function loadDraft() {
  const d = await db();
  const meta = await new Promise((res, rej) => {
    const r = d.transaction('kv').objectStore('kv').get('draft');
    r.onsuccess = () => res(r.result || null);
    r.onerror = () => rej(r.error);
  });
  if (!meta) return null;
  const docs = await new Promise((res, rej) => {
    const r = d.transaction('docs').objectStore('docs').openCursor();
    const out = [];
    r.onsuccess = () => {
      const c = r.result;
      if (!c) return res(out);
      out.push({ id: c.key, ...c.value });
      c.continue();
    };
    r.onerror = () => rej(r.error);
  });
  return { meta, docs };
}

export async function clearDraft() {
  const d = await db();
  await new Promise((res, rej) => {
    const t = d.transaction(['kv', 'docs'], 'readwrite');
    t.objectStore('kv').delete('draft');
    t.objectStore('docs').clear();
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
  saved.clear();
}

export async function backupDraft() {
  const previous = await loadDraft();
  if (!previous?.meta?.pages?.length) return false;
  const d = await db();
  await new Promise((resolve, reject) => {
    const t = d.transaction('kv', 'readwrite');
    t.objectStore('kv').put(previous, 'previous-draft');
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => reject(t.error);
  });
  return true;
}
export async function loadPreviousDraft() {
  const d = await db();
  return new Promise((resolve, reject) => {
    const r = d.transaction('kv').objectStore('kv').get('previous-draft');
    r.onsuccess = () => resolve(r.result || null);
    r.onerror = () => reject(r.error);
  });
}

/* ---------- 最近打开的文件（独立库，最多 RECENT_MAX 份） ---------- */
const RECENT_DB = 'pdf-studio-recent';
const RECENT_MAX = 6;
const RECENT_SIZE_MAX = 60 * 1024 * 1024;
let rdbp = null;
let recentWrites = Promise.resolve();

function rdb() {
  if (!rdbp) {
    rdbp = new Promise((res, rej) => {
      const req = indexedDB.open(RECENT_DB, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'id' });
      };
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
  }
  return rdbp;
}

function readRecent(d) {
  return new Promise((res, rej) => {
    const r = d.transaction('files').objectStore('files').openCursor();
    const out = [];
    r.onsuccess = () => {
      const c = r.result;
      if (!c) return res(out);
      out.push(c.value);
      c.continue();
    };
    r.onerror = () => rej(r.error);
  });
}

/** 存一份最近文件（同名同大小去重，最多 RECENT_MAX 份） */
export function addRecent(name, bytes) {
  const task = recentWrites.then(() => saveRecent(name, bytes));
  recentWrites = task.catch(() => undefined);
  return task;
}
async function saveRecent(name, bytes) {
  if (!bytes || !bytes.length || bytes.length > RECENT_SIZE_MAX) return;
  const copy = bytes instanceof Uint8Array ? bytes.slice(0) : new Uint8Array(bytes.slice(0));
  const d = await rdb();
  const all = await readRecent(d);
  const drop = all.filter((x) => x.name === name && x.size === copy.length).map((x) => x.id);
  const keep = all.filter((x) => !drop.includes(x.id)).sort((a, b) => b.at - a.at).slice(0, RECENT_MAX - 1);
  await new Promise((res, rej) => {
    const t = d.transaction('files', 'readwrite');
    const st = t.objectStore('files');
    const live = new Set(keep.map((x) => x.id));
    for (const item of all) if (!live.has(item.id)) st.delete(item.id);
    st.put({ id: `r${Date.now()}${Math.floor(Math.random() * 1000)}`, name, size: copy.length, at: Date.now(), bytes: copy });
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
  const dead = []; // Old entries were removed atomically with the new entry.
  if (dead.length) {
    const t2 = d.transaction('files', 'readwrite');
    for (const id of dead) t2.objectStore('files').delete(id);
  }
}

export async function listRecent() {
  const d = await rdb();
  const all = await readRecent(d);
  return all
    .sort((a, b) => b.at - a.at)
    .slice(0, RECENT_MAX)
    .map(({ bytes, ...meta }) => meta);
}

export async function getRecent(id) {
  const d = await rdb();
  return new Promise((res, rej) => {
    const r = d.transaction('files').objectStore('files').get(id);
    r.onsuccess = () => res(r.result || null);
    r.onerror = () => rej(r.error);
  });
}

export async function removeRecent(id) {
  const d = await rdb();
  await new Promise((res, rej) => {
    const t = d.transaction('files', 'readwrite');
    t.objectStore('files').delete(id);
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
  });
}
