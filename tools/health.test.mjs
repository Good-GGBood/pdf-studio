import assert from 'node:assert/strict';
import { pageSizeKey, rangeIdxs, sizeKeyAt, rangeSizeMix, lowWarnPages, diffMarksOf } from '../src/health.js';

let pass = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  pass += 1;
};

const mkCtx = (sizes) => {
  const pages = sizes.map((s, i) => ({ docId: 'd1', index: i, extraRot: 0 }));
  const pageSizeCache = new Map();
  const getPdf = async () => ({
    getPage: async (n) => {
      const s = sizes[n - 1];
      if (!s) throw new Error('no page');
      return { rotate: 0, getViewport: () => ({ width: s[0], height: s[1] }) };
    }
  });
  return { ctx: { S: { pages }, getPdf, normRot: (r) => ((r % 360) + 360) % 360, pageSizeCache, lowPageSet: new Set() }, pageSizeCache };
};

/* ---------- pageSizeKey ---------- */
ok(pageSizeKey({ docId: 'a', index: 2, extraRot: 90 }) === 'a:2:90', 'pageSizeKey 带旋转');
ok(pageSizeKey({ docId: 'a', index: 0 }) === 'a:0:0', 'pageSizeKey 缺省旋转补 0');
ok(pageSizeKey(null) === '', 'pageSizeKey 空值返回空串');

/* ---------- rangeIdxs ---------- */
ok(JSON.stringify(rangeIdxs([1, 3], [0, 0, 0, 0])) === '[1,3]', 'rangeIdxs 有范围照用');
ok(JSON.stringify(rangeIdxs([], [0, 0, 0])) === '[0,1,2]', 'rangeIdxs 空范围取全部');

/* ---------- sizeKeyAt ---------- */
{
  const { ctx, pageSizeCache } = mkCtx([[595.28, 841.89]]);
  const k = await sizeKeyAt(ctx, 0);
  ok(k === '595x842', 'sizeKeyAt 四舍五入到整数 pt：' + k);
  ok(pageSizeCache.size === 1, 'sizeKeyAt 成功写缓存');
  ok((await sizeKeyAt(ctx, 0)) === '595x842', 'sizeKeyAt 二次命中缓存');
  ok((await sizeKeyAt(ctx, 9)) === 'x', 'sizeKeyAt 越界返回 x');
  ok(pageSizeCache.size === 1, 'sizeKeyAt 失败不写缓存');
}

/* ---------- rangeSizeMix ---------- */
{
  const { ctx } = mkCtx([[595.28, 841.89], [595.28, 841.89], [612, 792]]);
  const mix = await rangeSizeMix(ctx, [], ctx.S.pages);
  ok(mix.first === '595x842', 'rangeSizeMix 取最多的纸型');
  ok(mix.diff === 1, 'rangeSizeMix 混排 1 页：' + mix.diff);
  ok(mix.kinds === 2, 'rangeSizeMix 两种纸型');
  ok(mix.total === 3 && mix.scanned === 3, 'rangeSizeMix 计数');
  ok(JSON.stringify(mix.pages.filter((p) => p.k !== mix.first).map((p) => p.n)) === '[3]', 'rangeSizeMix 混排页码');
  ok(mix.list[0][1] === 2, 'rangeSizeMix 纸型计数降序');
}
{
  const { ctx } = mkCtx([[612, 792], [612, 792]]);
  const mix = await rangeSizeMix(ctx, [0, 1], ctx.S.pages);
  ok(mix.diff === 0 && mix.kinds === 1, 'rangeSizeMix 单一纸型 diff 0');
}
{
  const { ctx } = mkCtx([]);
  const mix = await rangeSizeMix(ctx, [], []);
  ok(mix.first === '' && mix.diff === 0 && mix.total === 0, 'rangeSizeMix 空文档不炸');
}

/* ---------- lowWarnPages ---------- */
{
  const { ctx } = mkCtx([[1, 1], [1, 1], [1, 1]]);
  ctx.lowPageSet = new Set([0, 2]);
  ok(JSON.stringify(lowWarnPages(ctx, [], ctx.S.pages)) === '[0,2]', 'lowWarnPages 全范围');
  ok(JSON.stringify(lowWarnPages(ctx, [1, 2], ctx.S.pages)) === '[2]', 'lowWarnPages 只算导出范围');
}

/* ---------- diffMarksOf ---------- */
{
  const rows = [
    { name: '第 2 页 dpi', before: '199', after: '2', change: '变差' },
    { name: '第 3 页 dpi', before: '2', after: '300', change: '改善' },
    { name: '第 4 页纸张', before: '595x842', after: '612x792', change: '变化' },
    { name: '低清页数', before: '0', after: '2', change: '变化' },
    { name: '新增低清页', before: '—', after: '2', change: '变差' },
    { name: '第 9 页 dpi', before: '199', after: '2', change: '变差' }
  ];
  const marks = diffMarksOf(rows, 5);
  const at = (i) => marks.find((m) => m[0] === i) || [];
  ok(marks.length === 3, 'diffMarksOf 只认页级差异：' + marks.length);
  ok(at(1)[1] === 'worse' && at(1)[2] === 'dpi 199→2；低清', 'diffMarksOf 第 2 页变差带原因：' + at(1)[2]);
  ok(at(2)[1] === 'better', 'diffMarksOf 第 3 页改善');
  ok(at(3)[1] === 'info' && at(3)[2].indexOf('纸张') === 0, 'diffMarksOf 纸型变化记 info');
  ok(diffMarksOf(null, 3).length === 0, 'diffMarksOf 空输入');
  ok(diffMarksOf([{ name: '第 1 页 dpi', change: '变化', before: '1', after: '2' }], 3)[0][1] === 'info', 'diffMarksOf 未标方向的页级变化记 info');
}
{
  const rows = [
    { name: '新增低清页', before: '—', after: '2、4', change: '变差' },
    { name: '已不是低清', before: '3', after: '—', change: '改善' }
  ];
  const marks = diffMarksOf(rows, 5);
  const at = (i) => marks.find((m) => m[0] === i) || [];
  ok(at(1)[1] === 'worse' && at(1)[2] === '低清', '低清页新增按页标 worse');
  ok(at(3)[1] === 'worse', '低清页第 4 页也标');
  ok(at(2)[1] === 'better', '低清页修好标 better');
}
{
  const rows = [
    { name: '第 1 页 dpi', before: '199', after: '2', change: '变差' },
    { name: '第 1 页纸张', before: '595x842', after: '612x792', change: '变化' }
  ];
  const m = diffMarksOf(rows, 2)[0];
  ok(m[1] === 'worse' && m[2].indexOf('dpi') === 0 && m[2].indexOf('纸张') > 0, '同页多因合并：' + m[2]);
}

console.log('health tests passed: ' + pass);
