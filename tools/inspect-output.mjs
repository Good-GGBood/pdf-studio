// Read downloaded files using a separate PDF.js instance, outside the app.
import {readFileSync} from 'node:fs';
import {getDocument, OPS} from 'pdfjs-dist/legacy/build/pdf.mjs';

const task = getDocument({data: new Uint8Array(readFileSync(process.argv[2])), verbosity:0, disableFontFace:true});
try {
  const pdf = await task.promise;
  const {info} = await pdf.getMetadata();
  const result = {title:info.Title,author:info.Author,subject:info.Subject,
    fields:[], links:[], marks:[], pages:[], attachments:[]};
  const files = await pdf.getAttachments();
  result.attachments = files instanceof Map ? [...files.keys()] : Object.keys(files || {});
  for (let n=1; n<=pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const text = (await page.getTextContent()).items.map(i=>i.str).join('');
    result.marks.push(...text.match(/FIRST-ONLY|QA-\d+|CASE-A\d+/g) || []);
    const {width,height} = page.getViewport({scale:1});
    const ops = await page.getOperatorList();
    result.pages.push({source:text.match(/第\s*(\d+)\s*页/)?.[1], rotate:page.rotate,
      images:ops.fnArray.filter(n=>n===OPS.paintImageXObject).length, width, height});
    for (const a of await page.getAnnotations()) {
      if (a.subtype==='Widget') result.fields.push([a.fieldName,a.fieldValue]);
      if (a.subtype==='Link' && Array.isArray(a.dest)) result.links.push(1+await pdf.getPageIndex(a.dest[0]));
    }
  }
  process.stdout.write(JSON.stringify(result));
} finally {
  await task.destroy();
}
