import { PDFArray, PDFDict, PDFHexString, PDFStream, PDFString } from '@cantoo/pdf-lib';

// Pinned @cantoo/pdf-lib 2.11.1 encrypts streams, but not literal strings outside
// object streams. Upstream issue #183 documents the all-uncompressed workaround.
// Work on a freshly loaded document, flush pending objects, encrypt each string
// with its owning indirect object's key, and let the writer encrypt streams.
export async function saveEncrypted(document) {
  await document.flush();
  const context = document.context;
  const security = context.security;
  if (!security) throw new Error('尚未设置 PDF 加密参数。');
  const encryptRef = context.trailerInfo.Encrypt?.toString();
  for (const [reference, object] of context.enumerateIndirectObjects()) {
    if (reference.toString() === encryptRef) continue;
    const encrypt = security.getEncryptFn(reference.objectNumber, reference.generationNumber);
    const walk = (value) => {
      if (value instanceof PDFString || value instanceof PDFHexString) return PDFHexString.fromBytes(encrypt(value.asBytes()));
      if (value instanceof PDFDict) {
        for (const [key, child] of value.entries()) value.set(key, walk(child));
      } else if (value instanceof PDFArray) {
        for (let index = 0; index < value.size(); index++) value.set(index, walk(value.get(index)));
      } else if (value instanceof PDFStream) walk(value.dict);
      return value;
    };
    const encrypted = walk(object);
    if (encrypted !== object) context.assign(reference, encrypted);
  }
  return document.save({ useObjectStreams: false });
}
