import { tablesToCsvFiles } from './tables.js';

// Column order is intentional (e.g. 3,1); rows stay in document order.
// Reject a mixed valid/invalid list rather than exporting unrelated data.
export function tableIndexes(input, count, label, ordered = false) {
  const text = input.trim().replace(/(\d)\s*[-~–—]\s*(?=\d)/g,'$1-');
  if (!text) return Array.from({length:count},(_,i)=>i);
  const out = new Set();
  for (const token of text.split(/[,，、\s]+/)) {
    if (!/^\d+(?:-\d+)?$/.test(token)) throw new Error(label + '格式错误，请使用 1,3 或 2-5。');
    const [a,b=a] = token.split('-').map(Number);
    if (Math.min(a,b)<1 || Math.max(a,b)>count) throw new Error(label + '「' + token + '」超出 1–' + count + '。');
    for (let i=Math.min(a,b); i<=Math.max(a,b); i++) out.add(i-1);
  }
  return ordered ? [...out] : [...out].sort((a,b)=>a-b);
}

export function selectTables(tables, {rows='',cols='',merge=false,header=true}={}) {
  if (!tables.length) throw new Error('请至少勾选一张表。');
  const list = tables.map(t => {
    try {
      // The usual full export can reuse the extracted grid without making
      // a second copy on every click or format switch.
      if (!rows.trim() && !cols.trim() && (!merge || header)) return t;
      const width = t.rows.reduce((max,r)=>Math.max(max,r.length),0);
      const ri = tableIndexes(rows,t.rows.length,'行号');
      const ci = tableIndexes(cols,width,'列号',true);
      if (merge && (!header || ri[0] !== 0)) throw new Error('合并需要包含第一行表头。');
      return {page:t.page,number:t.number,hasFirst:ri[0]===0,rows:ri.map(r=>ci.map(c=>t.rows[r][c] ?? ''))};
    } catch (error) {
      throw new Error('第 ' + t.page + ' 页 · 表 ' + t.number + '：' + error.message);
    }
  });
  if (!merge || list.length===1) return list;
  const first = list[0].rows[0];
  const joined = [['原页码','原表号',...first]];
  for (const t of list) {
    const head = t.rows[0];
    if (first.length !== head.length || first.some((v,i)=>v!==head[i])) {
      throw new Error('第 ' + t.page + ' 页 · 表 ' + t.number + ' 的表头不同，请取消合并或调整所选列。');
    }
    for (let i=1;i<t.rows.length;i++) joined.push([t.page,t.number,...t.rows[i]]);
  }
  return [{name:'合并表格',rows:joined}];
}

export function asDelimited(table, separator, withSource=false) {
  return tablesToCsvFiles([[table]],[table.page],separator,null,null,withSource && !table.name)[0].csv;
}

export async function tableFile(tables, {format,separator=',',source=false,text=false,header=true}) {
  if (format==='xlsx') {
    const { tablesToXlsx } = await import('./xlsx.js');
    return tablesToXlsx(tables.map(t=>[t]),tables.map(t=>t.page),{text,header});
  }
  if (format==='zip') {
    const {default:JSZip} = await import('jszip');
    const zip = new JSZip();
    for (const t of tables) {
      const file = tablesToCsvFiles([[t]],[t.page],separator,null,null,source)[0];
      zip.file(file.name,'\ufeff'+file.csv);
    }
    return zip.generateAsync({type:'blob'});
  }
  return new Blob(['\ufeff',tables.map(t=>asDelimited(t,separator,source)).join('\r\n')],{type:'text/csv;charset=utf-8'});
}
