/** One worker, one job at a time; each job receives its own progress callback. */
export function makeOcrService(createWorker, paths) {
  let worker = null, language = '', progress = null, tail = Promise.resolve();
  const enqueue = (task) => { const job = tail.then(task); tail = job.catch(() => undefined); return job; };
  const dispose = async () => { const old = worker; worker = null; language = ''; if (old) await old.terminate(); };
  return {
    recognize: (canvas, lang, onProgress) => enqueue(async () => {
      progress = onProgress;
      try {
        if (worker && language !== lang) await dispose();
        if (!worker) {
          worker = await createWorker(lang, 1, { ...paths, logger: (m) => {
            if (m.status === 'recognizing text') progress?.(m.progress || 0);
            else if (/loading|initializing|downloading/i.test(m.status)) progress?.(0);
          } });
          language = lang;
        }
        return await worker.recognize(canvas, {}, { text: true, blocks: true });
      } catch (error) { await dispose().catch(() => undefined); throw error; }
      finally { progress = null; }
    }),
    dispose: () => enqueue(dispose),
  };
}
