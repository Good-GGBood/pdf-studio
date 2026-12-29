import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

const out = 'site/tools';
for (const [source, target] of [['dist', 'pdf-studio'], ['companion/edit-my-pdf/dist', 'edit-my-pdf']]) {
  const dest = out + '/' + target;
  rmSync(dest, { force: true, recursive: true });
  mkdirSync(dest, { recursive: true });
  cpSync(source, dest, { recursive: true });
}
writeFileSync('site/index.html', '<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><title>PDF Studio</title><meta http-equiv="refresh" content="0;url=/tools/pdf-studio/"><a href="/tools/pdf-studio/">打开 PDF Studio</a></html>');
console.log('Static site generated in site/. Start locally: npm run serve');
