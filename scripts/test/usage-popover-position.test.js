'use strict';
// 小窗落点与视口尺寸的关系：拖到某处后再缩小/放大窗口（或换屏导致 DPI 变化），
// 位置必须按比例跟随，不能夹紧后赖着不回，也不能把窗口尺寸记成落点的一部分。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function pick(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, '片段要能在 inject.js 里找到：' + startMarker);
  return injectSource.slice(start, end);
}

const mathSource = [
  pick('function usageNumber(value) {', 'function formatUsageTokens('),
  pick('function usageScalePopoverPos(', 'function scaledUsagePopoverPos('),
  pick('function clampUsagePopover(', 'function positionUsagePopover('),
].join('\n');

function sandbox(viewWidth, viewHeight) {
  const box = { window: { innerWidth: viewWidth, innerHeight: viewHeight } };
  vm.createContext(box);
  vm.runInContext(mathSource + '\nthis.scale = usageScalePopoverPos; this.clamp = clampUsagePopover;', box);
  return box;
}

test('落点按视口比例换算：窗口缩到 0.586 倍，left/top 同步缩', () => {
  const box = sandbox(1707, 912);
  const scaled = box.scale(1213, 166, 1707, 912, 1000, 640);
  assert.ok(Math.abs(scaled.left - 710.7) < 0.6, 'left 按宽度比例缩到约 711，实际 ' + scaled.left);
  assert.ok(Math.abs(scaled.top - 116.5) < 0.6, 'top 按高度比例缩到约 116，实际 ' + scaled.top);
});

test('换算后再夹紧：缩小后贴右边界但不越界，基准不被改写', () => {
  const box = sandbox(1000, 640);
  const scaled = box.scale(1213, 166, 1707, 912, 1000, 640);
  const placed = box.clamp(scaled.left, scaled.top, 240, 483);
  assert.deepStrictEqual({ left: placed.left, top: placed.top }, { left: 711, top: 116 });
  assert.ok(placed.left + 240 <= 1000 - 8, '右边留 8px 边距');
});

test('拖到右边界再缩小：夹到边界，放大回来仍回到用户松手的位置', () => {
  const base = { left: 1453, top: 166, vw: 1707, vh: 912 };
  const small = sandbox(1000, 640);
  const scaledSmall = small.scale(base.left, base.top, base.vw, base.vh, 1000, 640);
  const clampedSmall = small.clamp(scaledSmall.left, scaledSmall.top, 240, 483);
  assert.strictEqual(clampedSmall.left, 752, '缩小时贴到右边界');
  const big = sandbox(1707, 912);
  const scaledBack = big.scale(base.left, base.top, base.vw, base.vh, 1707, 912);
  const clampedBack = big.clamp(scaledBack.left, scaledBack.top, 240, 483);
  assert.deepStrictEqual({ left: clampedBack.left, top: clampedBack.top }, { left: base.left, top: base.top },
    '基准没被夹紧结果覆盖，放大回来必须回到原位');
});

test('换屏 DPI 变化（CSS 视口 1707→1138）也按比例跟随', () => {
  const box = sandbox(1138, 608);
  const scaled = box.scale(1213, 166, 1707, 912, 1138, 608);
  const placed = box.clamp(scaled.left, scaled.top, 240, 483);
  assert.ok(Math.abs(placed.left - 809) <= 1, '150%→100% 缩放后 left 约 809，实际 ' + placed.left);
  assert.ok(placed.left + 240 <= 1138 - 8, '换屏后仍在视口内');
});

test('落点记忆存像素 + 视口尺寸，v2 只作兼容来源', () => {
  assert.match(injectSource, /var USAGE_POP_POS_KEY = 'wbs-usage-pop-pos-v3'/, '新键存四段：left,top,vw,vh');
  assert.match(injectSource, /pos\.left \+ ',' \+ pos\.top \+ ',' \+ pos\.vw \+ ',' \+ pos\.vh/, '落盘带视口尺寸');
  assert.match(injectSource, /localStorage\.removeItem\(USAGE_POP_POS_LEGACY_KEY\)/, '读到旧格式后迁移并清掉 v2');
  assert.match(injectSource, /if \(conversationUsage\.posLoaded\) return conversationUsage\.pos;/, '位置只从 localStorage 读一次');
});

test('夹紧只作用于渲染，不回写基准；内容上移也不落盘', () => {
  const position = pick('function positionUsagePopover() {', 'function keepUsagePopoverInView()');
  assert.match(position, /var base = scaledUsagePopoverPos\(\);/, '先算缩放后的基准');
  assert.match(position, /var dragged = clampUsagePopover\(base\.left, base\.top, width, height\);/, '夹紧只吃基准');
  assert.doesNotMatch(position, /conversationUsage\.pos\s*=/, '定位过程绝不能改写基准');
  assert.doesNotMatch(position, /localStorage\.setItem/, '重定位不写存储，避免把临时夹紧当真位置');
  assert.match(position, /popover\.style\.maxHeight = Math\.max\(0, Math\.floor\(window\.innerHeight - dragged\.top - 8\)\) \+ 'px';/,
    '高度每次按当前视口重算，缩小时不裁、放大后能长回来');

  const keep = pick('function keepUsagePopoverInView() {', 'function wireUsagePopoverDrag(');
  assert.doesNotMatch(keep, /localStorage\.setItem/, '内容变长引起的上移只是临时修正，写盘会让小窗越调越靠上');
  assert.match(keep, /if \(conversationUsage\.dragLeft !== null\) conversationUsage\.dragTop = top;/, '只改渲染缓存');
});

test('松手、调宽都记新落点，双击清空回到贴边', () => {
  assert.match(injectSource, /saveUsagePopoverPos\(conversationUsage\.dragLeft, conversationUsage\.dragTop\);\n\s*positionUsagePopover\(\);/,
    '拖动松手落盘再重定位');
  const resize = pick('function wireUsagePopoverResize(', '// 布局顺序：模块顺序与瓦片顺序各自落盘');
  assert.match(resize, /saveUsagePopoverPos\(conversationUsage\.dragLeft, conversationUsage\.dragTop\);/, '调宽后同样记落点');
  const drag = pick('function wireUsagePopoverDrag(', 'function wireUsagePopoverResize(');
  assert.match(drag, /clearUsagePopoverPos\(\);/, '双击清空落点');
  assert.doesNotMatch(drag, /localStorage\.removeItem\('wbs-usage-pop-pos-v2'\)/, '不再直接动旧键');
});

test('窗口尺寸变化会重新走一遍定位', () => {
  assert.match(injectSource, /listen\(window, 'resize', function \(\) \{ positionUsagePopover\(\); \}\);/, 'resize 触发重定位');
});
