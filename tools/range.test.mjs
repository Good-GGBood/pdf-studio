// 第二百三十批：页码范围语法（parseRangeEx / rangeBrief）的单元测试
import assert from 'node:assert/strict';
import { parseRangeEx, parseRange, rangeBrief } from '../src/util.js';

let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); pass += 1; console.log('  ok - ' + msg); };
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); pass += 1; console.log('  ok - ' + msg); };

console.log('range');

const T = 10;
/* ---------- 基本写法 ---------- */
eq(parseRangeEx('', T).idxs.length, 10, '留空 = 全部页');
eq(parseRangeEx('1-3,5', T).idxs, [0, 1, 2, 4], '1-3,5 照旧');
eq(parseRangeEx('3-1', T).idxs, [0, 1, 2], '倒着写 3-1 也能认');
eq(parseRange('2', T), [1], '单页号');

/* ---------- odd / even ---------- */
eq(parseRangeEx('odd', T).idxs, [0, 2, 4, 6, 8], 'odd = 奇数页');
eq(parseRangeEx('even', T).idxs, [1, 3, 5, 7, 9], 'even = 偶数页');
eq(parseRangeEx('奇数页', T).idxs, [0, 2, 4, 6, 8], '中文「奇数页」');
eq(parseRangeEx('偶数', T).idxs, [1, 3, 5, 7, 9], '中文「偶数」');
eq(parseRangeEx('ODD', T).idxs, [0, 2, 4, 6, 8], '大写 ODD 也认');

/* ---------- lastN / firstN / -N ---------- */
eq(parseRangeEx('last3', T).idxs, [7, 8, 9], 'last3 = 最后 3 页');
eq(parseRangeEx('末2', T).idxs, [8, 9], '末2 = 最后 2 页');
eq(parseRangeEx('first2', T).idxs, [0, 1], 'first2 = 前 2 页');
eq(parseRangeEx('前3', T).idxs, [0, 1, 2], '前3 = 前 3 页');
eq(parseRangeEx('-3', T).idxs, [7, 8, 9], '-3 = 最后 3 页');
eq(parseRangeEx('last20', T).idxs.length, 10, 'last20 超出总页数时夹到全部页');

/* ---------- 混写与去重 ---------- */
eq(parseRangeEx('1,odd', T).idxs, [0, 2, 4, 6, 8], '混合写法结果去重并排序');
eq(parseRangeEx('10,1', T).idxs, [0, 9], '乱序输入按页序输出');

/* ---------- 错误与边界 ---------- */
ok(parseRangeEx('1-3,xx', T).error.includes('xx'), '认不出的片段进 error');
eq(parseRangeEx('1-3,xx', T).idxs, [0, 1, 2], '有错时仍然返回能认的部分');
ok(parseRangeEx('', T).error === '', '留空不报错');
eq(parseRangeEx('0', T).idxs, [], '0 页不存在（静默丢弃）');
eq(parseRangeEx('11', T).idxs, [], '超出总页数静默丢弃');
eq(parseRangeEx('1-99', T).idxs.length, 10, '1-99 夹到全部页');

/* ---------- rangeBrief ---------- */
ok(rangeBrief([0, 1, 2, 4]) === '1-3,5', 'rangeBrief 压回 1-3,5');
ok(rangeBrief([1, 3, 5]) === '2,4,6', '不连续的逐页列出');
ok(rangeBrief([]) === '无', '空数组写「无」');
ok(rangeBrief([0, 2, 4, 6, 8, 9, 10, 11]) === '1,3,5,7,9-12', '零散 + 连续混排');
ok(rangeBrief([0, 1, 2, 3, 4, 5, 6, 7], 3) === '1-8', '段数不多时不省略');
ok(rangeBrief([0, 2, 4, 6, 8, 10, 12, 14], 3) === '1,3,5…', '段数超上限时省略');

console.log(`\nrange tests passed: ${pass}/${pass}`);
