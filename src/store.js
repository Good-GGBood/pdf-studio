/* 草稿持久化：IndexedDB 存文档字节 + 编辑状态，刷新/崩溃后可恢复 */
const DB_NAME = 'pdf-studio';
const DB_VER = 1;

let dbp = null;
// Only reuse document bytes if this tab produced the last committed snapshot.
// Another tab can generate the very same local document IDs (d1, d2, …).
let saved = new Map();
let savedStamp;
let serial = 0;
const tab = Date.now() + '-' + Math.random();

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('本机存储事务未能完成。'));
  });
}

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
  const keep = new Set(meta.docIds);
  if (docs.length !== keep.size || docs.some(x => !keep.has(x.id)) || new Set(docs.map(x => x.id)).size !== keep.size) {
    throw new Error('草稿与文档列表不一致。');
  }
  const d = await db();
  const tx = d.transaction(['kv','docs'], 'readwrite');
  const done = transactionDone(tx);
  const kv = tx.objectStore('kv'), files = tx.objectStore('docs');
  const stamp = tab + '-' + ++serial;
  const old = kv.get('draft-stamp');
  old.onsuccess = () => {
    const reusable = savedStamp && savedStamp === old.result;
    for (const x of docs) {
      const prev = reusable && saved.get(x.id);
      if (!prev || prev.bytes !== x.bytes || prev.name !== x.name || prev.password !== x.password) {
        files.put({ name:x.name, bytes:x.bytes, password:x.password || null }, x.id);
      }
    }
    const keys = files.getAllKeys();
    keys.onsuccess = () => {
      for (const id of keys.result) if (!keep.has(id)) files.delete(id);
    };
    kv.put(meta, 'draft');
    kv.put(stamp, 'draft-stamp');
  };
  await done;
  savedStamp = stamp;
  saved = new Map(docs.map(x => [x.id,{ bytes:x.bytes, name:x.name, password:x.password }]));
}

// Read both stores under the same lock. Backup must not race a newer autosave.
async function snapshot(backup) {
  const d = await db();
  const tx = d.transaction(['kv','docs'], backup ? 'readwrite' : 'readonly');
  const done = transactionDone(tx);
  const kv = tx.objectStore('kv');
  const req = kv.get('draft');
  let result = null;
  req.onsuccess = () => {
    const meta = req.result;
    if (!meta?.docIds?.length) return;
    const docs = [];
    const files = tx.objectStore('docs');
    for (const id of meta.docIds) {
      const item = files.get(id);
      item.onsuccess = () => {
        if (item.result) docs.push({id,...item.result});
        if (docs.length === meta.docIds.length) {
          result = {meta,docs};
          if (backup && meta.pages?.length) kv.put(result, 'previous-draft');
        }
      };
    }
  };
  await done;
  return result;
}
export const loadDraft = () => snapshot(false);

export async function clearDraft() {
  const d = await db();
  await new Promise((res, rej) => {
    const t = d.transaction(['kv', 'docs'], 'readwrite');
    t.objectStore('kv').delete('draft');
    t.objectStore('kv').delete('draft-stamp');
    t.objectStore('docs').clear();
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
  saved.clear();
}

export async function backupDraft() {
  return !!(await snapshot(true))?.meta.pages?.length;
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
    }).catch(error => { rdbp = null; throw error; });
  }
  return rdbp;
}

// Keep data in Blob handles. Listing files must not deserialize six large
// Uint8Arrays on every render. Legacy byte-array records remain readable.
function queueRecent(action) {
  const task = recentWrites.then(action);
  recentWrites = task.catch(() => undefined);
  return task;
}
const newest = (a, b) => b.at - a.at;
export function addRecent(name, bytes) {
  if (!bytes?.byteLength || bytes.byteLength > RECENT_SIZE_MAX) return Promise.resolve(false);
  const file = new Blob([bytes], {type:'application/pdf'});
  return queueRecent(async () => {
    // On non-secure origins without SubtleCrypto preserve both files rather
    // than deleting a potentially different revision with the same size.
    const digest = globalThis.crypto?.subtle
      ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))).join('.')
      : null;
    const d = await rdb();
    const tx = d.transaction('files', 'readwrite');
    const done = transactionDone(tx);
    const files = tx.objectStore('files');
    const all = files.getAll();
    all.onsuccess = () => {
      const items = all.result.sort(newest);
      const at = Math.max(Date.now(), (items[0]?.at || 0) + 1);
      const same = items.find(item => digest && item.digest === digest && item.name === name);
      const id = same?.id || 'r' + at;
      for (const item of items.filter(item => item.id !== id).slice(RECENT_MAX - 1)) files.delete(item.id);
      files.put({ id, name, size:file.size, at, digest, bytes:file });
    };
    await done;
    return true;
  });
}

export async function listRecent() {
  await recentWrites;
  const d = await rdb();
  const tx = d.transaction('files');
  const all = tx.objectStore('files').getAll();
  await transactionDone(tx);
  return all.result.sort(newest).slice(0, RECENT_MAX).map(({id,name,size,at}) => ({id,name,size,at}));
}

export async function getRecent(id, asFile = false) {
  await recentWrites;
  const d = await rdb();
  const tx = d.transaction('files');
  const req = tx.objectStore('files').get(id);
  await transactionDone(tx);
  const item = req.result;
  if (!item) return null;
  if (asFile) return new File([item.bytes], item.name, {type:'application/pdf'});
  if (item.bytes instanceof Blob) item.bytes = new Uint8Array(await item.bytes.arrayBuffer());
  return item;
}

function changeRecent(operation) {
  return queueRecent(async () => {
    const d = await rdb();
    const tx = d.transaction('files','readwrite');
    operation(tx.objectStore('files'));
    await transactionDone(tx);
  });
}
export const removeRecent = id => changeRecent(files => files.delete(id));
export const clearRecent = () => changeRecent(files => files.clear());
