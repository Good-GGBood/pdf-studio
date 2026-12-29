/** Use the same effective values for editing, restored drafts, progress and export. */
export function fieldValue(field, changes) {
  return Object.hasOwn(changes, field.name) ? changes[field.name] : field.value;
}

export function fieldFilled(field, changes) {
  const value = fieldValue(field, changes);
  return field.type === 'PDFCheckBox' ? value === true : String(value ?? '').trim().length > 0;
}

export function clearedForm(fields) {
  return Object.fromEntries(fields.filter(f => !f.readOnly)
    .map(f => [f.name, f.type === 'PDFCheckBox' ? false : '']));
}

// Parse whole records rather than splitting on newlines inside quoted PDF values.
export function csvRecords(text) {
  const rows = [];
  let row = [], value = '', quoted = false;
  function endRow() {
    row.push(value);
    if (row.some(cell => cell.trim())) rows.push(row);
    row = []; value = '';
  }
  text = text.replace(/^\ufeff/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { value += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && ch === ',') {
      row.push(value); value = '';
    } else if (!quoted && (ch === '\n' || ch === '\r')) {
      endRow();
      if (ch === '\r' && text[i + 1] === '\n') i++;
    } else value += ch;
  }
  if (quoted) throw new Error('CSV 中有未闭合的引号，未导入任何值。');
  endRow();
  return rows;
}

export function importFormCsv(text, fields) {
  const [head, ...rows] = csvRecords(text);
  if (!head || head.length < 2 || !rows.length) throw new Error('需要包含字段名和值的 CSV 表头及数据行。');
  const headers = head.map(x => x.trim().toLowerCase());
  const column = (names, fallback) => {
    const index = headers.findIndex(h => names.includes(h));
    return index < 0 ? fallback : index;
  };
  const key = column(['字段名','名称','名字','name','field'], 0);
  const val = column(['值','内容','value','val'], Math.min(2, headers.length - 1));
  if (key === val) throw new Error('请分别提供字段名和值两列。');
  const byName = new Map(fields.map(f => [f.name, f]));
  const changes = Object.create(null);
  let skipped = 0;
  for (const row of rows) {
    const field = byName.get(row[key]) || byName.get(row[key]?.trim());
    let value = row[val];
    if (!field || field.readOnly || value === undefined ||
        (value && field.options?.length && !field.options.includes(value))) {
      skipped++;
      continue;
    }
    if (field.type === 'PDFCheckBox') {
      const check = value.trim().toLowerCase();
      if (!['true','yes','是','1','false','no','否','0',''].includes(check)) {
        skipped++;
        continue;
      }
      value = ['true','yes','是','1'].includes(check);
    }
    changes[field.name] = value;
  }
  return { changes, skipped };
}
