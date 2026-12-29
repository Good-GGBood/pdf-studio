import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
const out = path.resolve('dist');
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
let sourceCommit = null;
try { sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }).trim(); }
catch { /* Source archives have no .git directory. */ }
const licenses = path.join(out, 'licenses'); mkdirSync(licenses, { recursive: true });
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const notices = ['PDF Studio · https://github.com/Good-GGBood/pdf-studio', 'MIT. See licenses/PDF-Studio.txt and SOURCE.json.',
  'All document processing is local to the browser. OCR resources, PDF.js assets and fonts are self-hosted.',
  'Noto Sans SC font: SIL Open Font License 1.1; see licenses/Noto-OFL.txt. Font metadata attribution remains embedded.',
  'OCR models: tesseract-ocr/tessdata, Apache-2.0. SHA256 and exact shipped files are listed in SOURCE.json.',
  'Local compatibility patch for @cantoo/pdf-lib 2.11.1 encrypted strings: https://github.com/cantoo-scribe/pdf-lib/issues/183 . See src/encrypted-save.js.',
  'Bundled dependency notices:'];
copyFileSync('LICENSE',path.join(licenses,'PDF-Studio.txt'));
const dependencies=[];
for (const [location, info] of Object.entries(lock.packages)) {
  if (!location || info.dev || !existsSync(location)) continue;
  const file=path.join(location,'package.json'); if(!existsSync(file))continue;
  const pkg=JSON.parse(readFileSync(file,'utf8'));const name=pkg.name||location;
  dependencies.push({name,version:pkg.version,license:pkg.license||info.license,repository:pkg.repository});
  notices.push(`${name}@${pkg.version}: ${pkg.license||info.license||'See package license'}`);
  for(const entry of readdirSync(location,{withFileTypes:true})) {
    if(entry.isFile() && /^(licen[cs]e|copying|notice|ofl)([.\-_]|$)/i.test(entry.name))
      copyFileSync(path.join(location,entry.name),path.join(licenses,`${name.replace(/[^a-zA-Z0-9._-]/g,'_')}-${entry.name}.txt`));
  }
}
copyFileSync('public/licenses/Noto-OFL.txt',path.join(licenses,'Noto-OFL.txt'));
copyFileSync('public/licenses/tessdata-Apache-2.0.txt',path.join(licenses,'tessdata-Apache-2.0.txt'));
const assets=['fonts/NotoSansSC-Regular.ttf','tessdata/eng.traineddata.gz','tessdata/chi_sim.traineddata.gz',...readdirSync('public/tesseract').map(n=>'tesseract/'+n)];
const files=assets.map(name=>{const bytes=readFileSync('public/'+name);return {path:name,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};});
writeFileSync(path.join(out,'THIRD-PARTY.txt'),notices.join('\n')+'\n');
writeFileSync(path.join(out,'SOURCE.json'),JSON.stringify({source_commit:sourceCommit,local_version:version,ocr_model_tree:'ced78752cc61322fb554c280d13360b35b8684e4',dependencies,assets:files,references:['https://fabric5.fabricjs.com/docs/fabric.js.html','https://github.com/fabricjs/fabric.js/issues/8177','https://mozilla.github.io/pdf.js/api/draft/api.js.html','https://github.com/vr-patel/editmypdf','https://help.wps.com/c/wps-pdf-quick-start/2080534340240166914-guide-to-using-ribbon-feature-in-wps-pdf','https://github.com/microsoft/fluentui','https://github.com/mozilla/pdf.js/blob/master/web/viewer.html','https://github.com/mozilla/pdf.js','https://github.com/cantoo-scribe/pdf-lib','https://github.com/cantoo-scribe/fontkit','https://github.com/fabricjs/fabric.js','https://github.com/naptha/tesseract.js','https://github.com/tesseract-ocr/tessdata','https://github.com/notofonts/noto-cjk']},null,2));
console.log(`Packaged self-hosted resources and ${dependencies.length} dependency notices.`);
