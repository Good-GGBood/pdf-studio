import assert from 'node:assert/strict';
import { indentText } from '../src/util.js';
import { tableToText } from '../src/tables.js';

let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); pass++; };

/* 1. 基本缩进：以最左非空行为基准，按字宽一半折算空格 */
{
  const rows = [
    { x0: 60, text: '标题行', size: 20 },
    { x0: 60, text: '正文第一行', size: 10 },
    { x0: 110, text: '缩进 50pt 的行', size: 10 },
    { x0: 60, text: '正文第三行', size: 10 },
  ];
  const out = indentText(rows);
  ok(out.length === 4, '四行都保留');
  ok(out[0] === '标题行', `首行无缩进（${out[0]}）`);
  ok(out[1] === '正文第一行', '基准行无缩进');
  ok(out[2].indexOf('缩进') === 8, `缩进行有前导空格（实际 ${out[2].indexOf('缩进')}）`);
  ok(out[3] === '正文第三行', '回到基准行无缩进');
}

/* 2. 最多 8 级，且不会出现负数 */
{
  const rows = [{ x0: 0, text: '左', size: 10 }, { x0: 999, text: '很远', size: 10 }];
  const out = indentText(rows);
  ok(out[1].indexOf('很远') === 8, `夹到 8 个空格（实际 ${out[1].indexOf('很远')}）`);
}

/* 3. 自定义上限 */
{
  const rows = [{ x0: 0, text: 'a', size: 10 }, { x0: 999, text: 'b', size: 10 }];
  ok(indentText(rows, 3)[1].indexOf('b') === 3, 'maxPad=3 生效');
}

/* 4. 空行保留、末尾空行去掉、行尾空白去掉 */
{
  const rows = [
    { x0: 10, text: '第一行   ', size: 10 },
    { x0: 10, text: '   ', size: 10 },
    { x0: 10, text: '第三行', size: 10 },
    { x0: 10, text: '', size: 10 },
  ];
  const out = indentText(rows);
  ok(out[0] === '第一行', `行尾空白被去掉（${JSON.stringify(out[0])}）`);
  ok(out[1] === '', '中间空行保留成空串');
  ok(out.length === 3, `末尾空行去掉（长度 ${out.length}）`);
}

/* 5. 空输入 / 全空行 */
{
  ok(indentText([]).length === 0, '空数组返回空数组');
  ok(indentText(null).length === 0, 'null 也安全');
  ok(indentText([{ x0: 5, text: '   ', size: 10 }]).length === 0, '全是空行时返回空数组');
}

/* 6. 字号缺失也不炸（step 有下限 2） */
{
  const rows = [{ x0: 0, text: 'x', size: 0 }, { x0: 4, text: 'y', size: 0 }];
  const out = indentText(rows);
  ok(out[1].indexOf('y') === 1, `size=0 时按默认 10pt 折算（实际 ${out[1].indexOf('y')}）`);
}

/* 7. 缩进档位 unit：2 / 4 / 0 */
{
  // 10pt 字、偏移 10pt → 2 级（step=5），再乘 unit
  const rows = [{ x0: 0, text: 'a', size: 10 }, { x0: 10, text: 'b', size: 10 }];
  ok(indentText(rows, 8, 2)[1].indexOf('b') === 4, `unit=2 时 2 级缩进 = 4 空格（实际 ${indentText(rows, 8, 2)[1].indexOf('b')}）`);
  ok(indentText(rows, 8, 4)[1].indexOf('b') === 8, 'unit=4 时 2 级缩进 = 8 空格');
  ok(indentText(rows, 8, 0)[1].indexOf('b') === 0, 'unit=0 时全部顶格');
  ok(indentText(rows)[1].indexOf('b') === 2, '不传 unit 时按 1 级 1 空格');
}

/* 8. 表格原始行（raw）原样输出，不参与缩进基准计算 */
{
  const rows = [
    { x0: 60, text: '标题', size: 10 },
    { raw: 'A | B | C' },
    { x0: 60, text: '正文', size: 10 },
  ];
  const out = indentText(rows);
  ok(out[1] === 'A | B | C', `raw 行原样输出（${out[1]}）`);
  ok(out[0] === '标题' && out[2] === '正文', 'raw 行不影响基准 x');
}

/* 9. tableToText：列用 | 连接，被跨列覆盖的格（span 0）跳过 */
{
  const t = { rows: [['Region', 'Units', 'Revenue'], ['SALES 2026', '', 'Total']], spans: [[1, 1, 1], [2, 0, 1]] };
  const out = tableToText(t);
  ok(out.length === 2, '两行都输出');
  ok(out[0] === 'Region | Units | Revenue', `普通行（${out[0]}）`);
  ok(out[1] === 'SALES 2026 | Total', `跨列行不重复输出空格（${out[1]}）`);
}

/* 10. tableToText 容错：空表、缺 spans、null 单元格 */
{
  ok(tableToText({}).length === 0, '空表返回空数组');
  ok(tableToText(null).length === 0, 'null 安全');
  ok(tableToText({ rows: [[null, 'x']] })[0] === ' | x', `null 当空串（${tableToText({ rows: [[null, 'x']] })[0]}）`);
}

console.log(`\ntext tests passed: ${pass}/${pass}`);
