// Same protocol is bundled by both editors. Documents stay in this browser's IndexedDB.
const DB = 'hk-pdf-editor-transfer';
const STORE = 'pending';
export const TRANSFER_TTL = 15 * 60 * 1000;
const MAX_BYTES = 256 * 1024 * 1024;
let opening;

function database() {
  if (!opening) {
    opening = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
      request.onsuccess = () => {
        request.result.onversionchange = () => { request.result.close(); opening = null; };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error || new Error('无法打开本机文档中转存储。'));
      request.onblocked = () => reject(new Error('本机文档存储正被其他页面占用，请刷新后重试。'));
    }).catch((error) => { opening = null; throw error; });
  }
  return opening;
}

function validEditor(editor) { return editor === 'studio' || editor === 'edit'; }
function validToken(token) { return typeof token === 'string' && /^[a-f0-9-]{36}$/.test(token); }
function pdfBytes(bytes) {
  const value = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!value.length || value.length > MAX_BYTES) throw new Error('文档为空或超过 256 MB，请先下载文件再手动打开。');
  const header = new TextDecoder('latin1').decode(value.subarray(0, 1024));
  if (!header.includes('%PDF-')) throw new Error('中转内容不是有效的 PDF 文件。');
  return value;
}

export async function putTransfer({ bytes, name, source, target }, now = Date.now()) {
  if (!validEditor(source) || !validEditor(target) || source === target) throw new Error('无效的编辑器中转目标。');
  const data = pdfBytes(bytes);
  const db = await database();
  const id = crypto.randomUUID();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    const store = transaction.objectStore(STORE);
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (item) { if (item.value.expiresAt <= now) item.delete(); item.continue(); }
    };
    store.put({ id, version: 1, bytes: data.slice(), name: String(name || 'document.pdf').slice(0, 240), source, target, createdAt: now, expiresAt: now + TRANSFER_TTL });
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () => reject(transaction.error || new Error('本机空间不足，无法中转文档。请先下载 PDF。'));
  });
  return id;
}

export async function readTransfer(id, target, now = Date.now()) {
  if (!validToken(id) || !validEditor(target)) return null;
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    const store = transaction.objectStore(STORE);
    const request = store.get(id);
    let value = null, failure = null;
    request.onsuccess = () => {
      const found = request.result;
      if (found && found.expiresAt <= now) store.delete(id);
      else if (found && found.version === 1 && found.target === target) {
        try { value = { ...found, bytes: pdfBytes(found.bytes).slice() }; }
        catch (error) { failure = error; transaction.abort(); }
      }
    };
    transaction.oncomplete = () => resolve(value);
    transaction.onerror = transaction.onabort = () => reject(failure || transaction.error || new Error('读取本机中转文档失败。'));
  });
}

// Acknowledge only after the receiving editor has opened and durably saved the PDF.
export async function acknowledgeTransfer(id, target) {
  if (!validToken(id) || !validEditor(target)) return;
  const db = await database();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    const store = transaction.objectStore(STORE);
    const request = store.get(id);
    request.onsuccess = () => { if (request.result?.target === target) store.delete(id); };
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () => reject(transaction.error);
  });
}
