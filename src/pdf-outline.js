export async function outlinePages(pdf, offset = 0) {
  const rows = [];
  const walk = async (items, depth) => {
    if (depth > 16 || rows.length >= 10000) return;
    for (const item of items || []) {
      if (rows.length >= 10000) break;
      let index = null;
      try {
        const dest = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
        if (dest?.[0] !== undefined) index = typeof dest[0] === 'number' ? dest[0] : await pdf.getPageIndex(dest[0]);
      } catch { /* Unsupported external destination. */ }
      const valid = Number.isInteger(index) && index >= 0 && index < pdf.numPages;
      if (valid) rows.push({ title: String(item.title || '未命名'), page: offset + index, depth: Math.min(4, depth) });
      await walk(item.items, depth + (valid ? 1 : 0));
    }
  };
  try { await walk(await pdf.getOutline(), 0); } catch { /* No usable document outline. */ }
  return rows;
}
