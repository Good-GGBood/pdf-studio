/** The write may finish after another edit. Never mark that newer edit as persisted. */
export async function persistDraftVersion(meta, docs, version, currentVersion, write) {
  await write(meta, docs);
  return currentVersion() === version;
}

/** Manual transfer must await an already-running autosave, not report it as failure. */
export function shareDraftSave(write) {
  let pending = null;
  return () => {
    if (!pending) pending = Promise.resolve().then(write).finally(() => { pending = null; });
    return pending;
  };
}
