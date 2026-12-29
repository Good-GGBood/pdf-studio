/** Validate/decrypt first. The UI commits these records only if the entire batch succeeds. */
export async function stagePdfFiles(files, { open, decrypt, password, fail, dispose }) {
  const records = [];
  for (const file of files) {
    let pdf;
    try {
      const original = new Uint8Array(await file.arrayBuffer());
      let bytes = original;
      try { pdf = await open(original); }
      catch (error) {
        if (error.name !== 'PasswordException') throw error;
        const key = await password(file.name);
        if (!key) continue;
        pdf = await open(original, key);
        bytes = await decrypt(original, key);
      }
      records.push({ name: file.name, bytes, original, pdf });
    } catch (error) {
      if (pdf) await dispose(pdf);
      fail(file.name, error);
    }
  }
  return records;
}

/** Picker intent belongs to one selection, never to the next unrelated Open. */
export function createPdfPicker({ input, hasDocument, open, onBusy = () => {}, fail = () => {} }) {
  let append = false, loading = false;
  input.addEventListener('cancel', () => { append = false; });
  input.addEventListener('change', async () => {
    const files = Array.from(input.files || []), mode = append;
    append = false;
    if (!files.length || loading) return;
    loading = true; onBusy(true);
    try { await open(files, mode); }
    catch (error) { fail(error); }
    finally { input.value = ''; loading = false; onBusy(false); }
  });
  return mode => {
    if (loading) return false;
    append = mode === 'append' && !!hasDocument();
    input.value = '';
    input.click();
    return true;
  };
}
