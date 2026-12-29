export class SupersededPdfOutput extends Error {
  constructor() { super("编辑内容已更新，请再点一次下载 PDF。"); }
}

/** Preview and download share one immutable snapshot; serialize work and skip stale queues. */
export class PdfOutputCache<Key> {
  private cached: { key: Key; result: Promise<Uint8Array> } | null = null;
  private tail: Promise<unknown> = Promise.resolve();

  get(key: Key, build: () => Promise<Uint8Array>, isCurrent: () => boolean): Promise<Uint8Array> {
    if (this.cached?.key === key) return isCurrent() ? this.cached.result : Promise.reject(new SupersededPdfOutput());
    const result = this.tail.then(async () => {
      if (!isCurrent()) throw new SupersededPdfOutput();
      const bytes = await build();
      if (!isCurrent()) throw new SupersededPdfOutput();
      return bytes;
    });
    const entry = { key, result };
    this.cached = entry;
    this.tail = result.catch(() => undefined);
    void result.catch(() => { if (this.cached === entry) this.cached = null; });
    return result;
  }
}
