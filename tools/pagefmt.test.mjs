// pagefmt.js 的单元测试：纯函数，不依赖 DOM / 应用状态。
import * as PF from '../src/pagefmt.js';

let pass = 0;
const ok = (cond, msg) => {
  if (!cond) throw new Error('FAIL: ' + msg);
  pass++;
};

const A4 = [595.28, 841.89, 'A4'];
const LETTER = [612, 792, 'Letter'];

// chr10
ok(PF.chr10() === '\n', 'chr10 返回换行');

// mmOfKey
ok(PF.mmOfKey('595x842') === '210×297mm', 'mmOfKey A4 整数尺寸');
ok(PF.mmOfKey('612x792') === '216×279mm', 'mmOfKey Letter');
ok(PF.mmOfKey('') === '', 'mmOfKey 空串返回空');
ok(PF.mmOfKey('abc') === '', 'mmOfKey 非法输入返回空');
ok(PF.mmOfKey(null) === '', 'mmOfKey null 返回空');

// sizeKeyLabel（sizes 由调用方传入）
ok(PF.sizeKeyLabel('595x842', [A4, LETTER]) === 'A4', 'sizeKeyLabel 认 A4');
ok(PF.sizeKeyLabel('612x792', [A4, LETTER]) === 'Letter', 'sizeKeyLabel 认 Letter');
ok(PF.sizeKeyLabel('500x700', [A4]) === '176×247', 'sizeKeyLabel 认不出退回毫米');
ok(PF.sizeKeyLabel('595x842') === '210×297', 'sizeKeyLabel 不传 sizes 退回毫米（无 mm 后缀）');
ok(PF.sizeKeyLabel('oops', [A4]) === '', 'sizeKeyLabel 非法键返回空');

// szTxt
ok(PF.szTxt(3072) === '3 KB', 'szTxt KB');
ok(PF.szTxt(0) === '0 KB', 'szTxt 0');
ok(PF.szTxt(1048576) === '1.0 MB', 'szTxt MB 边界');
ok(PF.szTxt(1572864) === '1.5 MB', 'szTxt 1.5MB');

// fmtWhen：用本地时间构造，避免时区差异
const t = new Date(2026, 10, 30, 19, 43, 0).getTime();
ok(PF.fmtWhen(t) === '2026/11/30 19:43', 'fmtWhen 格式');
ok(PF.fmtWhen(0) === '—', 'fmtWhen 空值');

// arrow
ok(PF.arrow(2, 2, ' 页') === '2 页 → 2 页（不变）', 'arrow 相同补（不变）');
ok(PF.arrow(1, 3, ' 页') === '1 页 → 3 页', 'arrow 不同不补');

// sizeKeyDims
ok(PF.sizeKeyDims('595x842').width === 595, 'sizeKeyDims width');
ok(PF.sizeKeyDims('595x842').height === 842, 'sizeKeyDims height');
ok(PF.sizeKeyDims('bad') === null, 'sizeKeyDims 非法返回 null');


/* ---------- 目标体积反推 ---------- */
{
  const rows = [{ q: '0.85', name: '高画质', bytes: 60000 }, { q: '0.72', name: '标准', bytes: 40000 }, { q: '0.6', name: '更小', bytes: 30000 }];
  ok(PF.pickQualityByTarget(rows, 50000).q === '0.72', '目标 50KB：选 40KB 的标准档');
  ok(PF.pickQualityByTarget(rows, 100000).q === '0.85', '目标 100KB：选最高画质档');
  const no = PF.pickQualityByTarget(rows, 10000);
  ok(!no.q && Math.abs(no.needScale - Math.sqrt(10000 / 30000)) < 1e-9, '三档都超：返回需要的渲染比例');
  ok(PF.pickQualityByTarget([], 1000) === null, '空档位返回 null');
}

/* ---------- 按目标体积挑渲染倍数 ---------- */
ok(PF.pickScaleAtMost([2, 3, 4], 2.4) === 2, '上限 2.4x：取 2x');
ok(PF.pickScaleAtMost([2, 3, 4], 3) === 3, '上限正好 3x：取 3x');
ok(PF.pickScaleAtMost([2, 3, 4], 9) === 4, '上限很高：取最大档');
ok(PF.pickScaleAtMost([2, 3, 4], 1.2) === 2, '上限低于最小档：取最小档兜底');
ok(PF.pickScaleAtMost([], 2) === 0, '空档位返回 0');
ok(PF.pickScaleAtMost(['3', 'x', '2'], 2.5) === 2, '非法值被过滤');

/* ---------- 重扫尺寸 ---------- */
ok(PF.needPx(595.28, 150) === 1240, 'A4 宽 150dpi → 1240 px');
ok(PF.needPx(841.89, 150) === 1754, 'A4 高 150dpi → 1754 px');
ok(PF.needPx(612, 300) === 2550, 'Letter 宽 300dpi → 2550 px');
ok(PF.needPx(0, 150) === 0 && PF.needPx(595.28, 0) === 0, '缺参数返回 0');
ok(PF.rescanLine(3, 2, 1240, 1754) === '第 3 页：现在 2 dpi，按 150 dpi 打印需 1240×1754 px', '重扫行文案');
ok(PF.rescanLine(1, 0, 2480, 3508, 300).includes('没有位图'), '无位图写「没有位图」');

/* ---------- 体检 JSON 比对 ---------- */
{
  const base = { pages: 2, mix: { diff: 0 }, low: [], perPage: [{ page: 1, dpi: 199, size: '595x842' }, { page: 2, dpi: 2, size: '595x842' }] };
  ok(PF.compareDiag(base, JSON.parse(JSON.stringify(base))).length === 0, '相同数据零差异');
  const after = JSON.parse(JSON.stringify(base));
  after.pages = 3;
  after.low = [2];
  after.perPage[0].dpi = 300;
  after.perPage[0].size = '612x792';
  after.perPage.push({ page: 3, dpi: 150, size: '595x842' });
  const rows = PF.compareDiag(base, after);
  ok(rows.length === 7, '七项变化（含第 3 页新增纸型）：' + rows.length);
  ok(rows.some((r) => r.name === '新增低清页' && r.change === '变差'), '新增低清标记变差');
  ok(rows.some((r) => r.name === '第 1 页 dpi' && r.after === '300'), 'dpi 变化');
  ok(rows.some((r) => r.name === '第 1 页 dpi' && r.change === '改善'), 'dpi 升高算改善');
  ok(rows.some((r) => r.name === '第 3 页 dpi' && r.change === '改善'), '新增页 dpi 0→150 算改善');
  ok(rows.some((r) => r.name === '第 1 页纸张'), '纸型变化');
  ok(rows.some((r) => r.name === '总页数' && r.after === '3'), '总页数变化');
  const fixed = JSON.parse(JSON.stringify(base));
  fixed.low = [2];
  fixed.perPage[1].dpi = 300;
  const gone = PF.compareDiag(fixed, base);
  ok(gone.some((r) => r.name === '已不是低清' && r.change === '改善'), '低清修复标改善');
}

/* ---- 页标签（PageLabels）换算 ---- */
{
  ok(PF.romanOf(1) === 'i', '罗马 1 = i');
  ok(PF.romanOf(4) === 'iv', '罗马 4 = iv');
  ok(PF.romanOf(1990) === 'mcmxc', '罗马 1990 = mcmxc');
  ok(PF.alphaOf(1) === 'a', '字母 1 = a');
  ok(PF.alphaOf(26) === 'z', '字母 26 = z');
  ok(PF.alphaOf(27) === 'aa', '字母 27 = aa');
  ok(PF.labelNum(3, 'D') === '3', 'D 样式十进制');
  ok(PF.labelNum(3, 'r') === 'iii', 'r 样式小写罗马');
  ok(PF.labelNum(3, 'R') === 'III', 'R 样式大写罗马');
  ok(PF.labelNum(3, 'a') === 'c', 'a 样式小写字母');
  ok(PF.labelNum(3, 'A') === 'C', 'A 样式大写字母');
  ok(PF.labelNum(3, 'none') === '', 'none 样式只留前缀');
  ok(PF.labelNum(3, 'X') === '3', '不认识的样式退回十进制');
  const ranges = [
    { from: 0, style: 'r', start: 1, prefix: '' },
    { from: 2, style: 'D', start: 1, prefix: 'P-' }
  ];
  ok(PF.labelAt(ranges, 0) === 'i', '第 1 页取第一段：i');
  ok(PF.labelAt(ranges, 1) === 'ii', '第 2 页取第一段：ii');
  ok(PF.labelAt(ranges, 2) === 'P-1', '第 3 页切到第二段：P-1');
  ok(PF.labelAt(ranges, 4) === 'P-3', '第 5 页第二段序号递增：P-3');
  ok(PF.labelAt([], 0) === '1', '没有规则时退回页码');
  ok(PF.labelAt([{ from: 1, style: 'D', start: 5, prefix: '' }], 0) === '1', '第一段不从 0 起时，前面按页码');
  const list = PF.labelList(ranges, 5);
  ok(list.length === 5, 'labelList 长度等于页数');
  ok(list.join(',') === 'i,ii,P-1,P-2,P-3', 'labelList 全文：' + list.join(','));
  ok(PF.labelList([], 2).join(',') === '1,2', '没有规则时 labelList 就是页码');
}

console.log('pagefmt tests passed: ' + pass + '/' + pass);

