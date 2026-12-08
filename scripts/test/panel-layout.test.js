'use strict';

// 「模型限制」弹层排版守卫。
//
// 历史缺陷：多账号摘要弹层只有 360px，却把「模型名 / 限制类型 / 预计解封 / 时间」
// 排成四列网格。右列的完整时间（约 200px）会把模型名列压到 0 宽，而模型名是
// nowrap 且没有 overflow:hidden，文字直接画到相邻单元格上，视觉上互相重叠。
//
// 锁定两件事：
//   1. 摘要行必须是「模型名 + 类型 / 标签 + 时间」两行，模型名超长时省略号截断；
//   2. 单账号弹层的五列行同样不能溢出，模型名列必须可截断。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function cssRule(selector) {
  const needle = selector + '{';
  const start = injectSource.indexOf(needle);
  assert.notEqual(start, -1, `找不到样式规则 ${selector}`);
  const end = injectSource.indexOf('}', start);
  assert.notEqual(end, -1, `样式规则 ${selector} 未闭合`);
  return injectSource.slice(start + needle.length, end);
}

test('多账号模型限制行必须两行排布，避免长模型名压到时间列', () => {
  const row = cssRule('.wbs-model-rate-limit-summary-row');
  assert.match(row, /display:flex/, '摘要行必须用 flex 布局');
  assert.match(row, /flex-direction:column/, '模型名与解封时间必须分两行');
  assert.doesNotMatch(row, /grid-template-columns/, '不能再回到横向多列网格');
});

test('摘要行的模型名超长必须省略号截断而不是溢出', () => {
  const model = cssRule('.wbs-model-rate-limit-summary-head .wbs-model-rate-limit-model');
  assert.match(model, /min-width:0/, 'flex 子项必须允许收缩');
  assert.match(model, /overflow:hidden/, '溢出必须裁剪');
  assert.match(model, /text-overflow:ellipsis/, '超长模型名必须显示省略号');
  assert.match(model, /white-space:nowrap/, '模型名不能换行撑高卡片');
  assert.match(injectSource, /class="wbs-model-rate-limit-model" title="' \+ escAttr\(name\)/, '截断后要保留完整名称的 title（属性必须转义）');
});

test('单账号弹层的模型名同样不能撑破五列网格', () => {
  const model = cssRule('.wbs-model-rate-limit-detail .wbs-model-rate-limit-model');
  assert.match(model, /overflow:hidden/);
  assert.match(model, /text-overflow:ellipsis/);
});

test('摘要行的 DOM 结构必须是两段容器，不能是四个平铺单元格', () => {
  assert.match(injectSource, /wbs-model-rate-limit-summary-head"><b class="wbs-model-rate-limit-model"/, '模型名与类型要放在同一行的头部容器');
  assert.match(injectSource, /wbs-model-rate-limit-summary-meta"><span class="wbs-model-rate-limit-reset-label"/, '标签与时间要放在同一行的说明容器');
});
