'use strict';

// 空会话模型选择、换模型后的窗口/思考同步、入口主题色传播的回归测试。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const injectSource = read('scripts/inject.js');
const daddyUiCss = read('scripts/daddy-ui.css');

function slice(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start);
  assert.ok(start > 0 && end > start, `无法提取 ${from}`);
  return injectSource.slice(start, end);
}

test('空会话只有 model provider 时也能读到模型选项', () => {
  const source = slice('function usageFiberOf(node) {', 'function usageOfficialContext() {');
  const modelFiber = {
    memoizedProps: {
      providers: {
        model: {
          selectedModel: { id: 'm-default', name: '默认模型', supportsReasoning: true },
          options: [
            { id: 'm-default', name: '默认模型', supportsReasoning: true, supportedEfforts: ['low', 'high'] },
            { id: 'm-fast', name: '快速模型', supportsReasoning: false },
          ],
          onChange() {},
        },
      },
    },
    return: null,
  };
  const toolbarNode = { __reactFiber$test: modelFiber };
  const sandbox = {
    document: {
      querySelectorAll(selector) {
        return selector === '[data-cr-input-toolbar]' ? [toolbarNode] : [];
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source + '\nthis.__bridge = usageProviderBridge;', sandbox, { filename: 'usage-provider.extracted.js' });
  const providers = sandbox.__bridge();
  assert.ok(providers && providers.model, '只有 model provider 也必须返回');
  assert.equal(providers.model.options.length, 2, '模型列表完整');
  assert.equal(providers.contextUsage, undefined, '空态不伪造上下文 provider');
});

test('上下文 provider 缺位时仍优先返回带 contextUsage 的完整结果', () => {
  const source = slice('function usageFiberOf(node) {', 'function usageOfficialContext() {');
  const fullFiber = {
    memoizedProps: { providers: { contextUsage: { usageByCategory: {} }, model: { options: [] } } },
    return: null,
  };
  const node = { __reactFiber$test: fullFiber };
  const sandbox = { document: { querySelectorAll: () => [node] } };
  vm.createContext(sandbox);
  vm.runInContext(source + '\nthis.__bridge = usageProviderBridge;', sandbox, { filename: 'usage-provider.extracted.js' });
  const providers = sandbox.__bridge();
  assert.ok(providers.contextUsage, '完整 providers 直接命中');
});

test('换模型立即作废旧草稿并触发两次重绘', () => {
  assert.match(injectSource, /clearUsageSliderDraft\('context'\);\s*clearUsageSliderDraft\('thinking'\);\s*conversationUsage\.modelSwitchAt = Date\.now\(\);/, '换模型清除上下文档位与思考强度草稿');
  assert.match(injectSource, /conversationUsage\.lastSig = '';\s*var switched = usageSwitchModelTo\(nextModelId\);/, '换模型后强制下一拍重算签名');
  assert.match(injectSource, /syncUsageOfficialViews\(120\);\s*syncUsageOfficialViews\(420\);/, '按宿主回包节奏补两次重绘');
  // 两个渲染器都要忽略刚换模型时的旧草稿值。
  assert.match(injectSource, /Date\.now\(\) - usageNumber\(conversationUsage\.modelSwitchAt\) < 1200\) clearUsageSliderDraft\('context'\)/, '上下文渲染忽略旧模型草稿');
  assert.match(injectSource, /Date\.now\(\) - usageNumber\(conversationUsage\.modelSwitchAt\) < 1200\) clearUsageSliderDraft\('thinking'\)/, '思考强度渲染忽略旧模型草稿');
});

test('换模型按宿主当前思考开关续用，不拿旧快照覆盖', () => {
  assert.match(injectSource, /var liveProviders = usageProviderBridge\(\);/, '换模型时重新读宿主 provider');
  assert.match(injectSource, /var baseThinking = liveSame && liveSelected\.isThinking === false \? false : currentThinking;/, '优先宿主当前思考开关');
  assert.match(injectSource, /var nextOptions = liveModel && Array\.isArray\(liveOptions\) && liveOptions\.length/, '优先宿主当前模型列表');
});

test('宿主侧换模型也会进签名并触发重绘', () => {
  assert.match(injectSource, /official\.modelId \+ ':' \+ \(official\.modelOptions \|\| \[\]\)\.length/, '模型 id 与选项数量进签名');
  assert.match(injectSource, /\(official\.lengths \|\| \[\]\)\.join\(','\)/, '上下文档位表进签名');
  assert.match(injectSource, /\(official\.efforts \|\| \[\]\)\.join\(','\)/, '思考档位表进签名');
  assert.match(injectSource, /\(official\.supportsThinking \? 1 : 0\)/, '思考可用性进签名');
});

test('主题卡片用自身强调色，深色下名称不发黑', () => {
  assert.match(injectSource, /--wbs-usage-accent:' \+ theme\.accent \+ ';--wbs-ui-accent:' \+ theme\.accent/, '每张卡片带自己的强调色变量');
  // 面板挂在 body 上拿不到浮层文字色，必须显式给前景色。
  assert.match(daddyUiCss, /\.wbs-usage-slider-config \.wbs-usage-slider-item-name \{\s*color: var\(--wbs-ui-fg\);/, '主题名使用语义前景色');
});

test('新建对话没有档位表时，上下文窗口也照常显示（锁住的一档）', () => {
  assert.match(injectSource, /host\.setAttribute\('data-has-options', lengths\.length \? '1' : '0'\)/, '上下文滑条标记是否有档位');
  assert.match(injectSource, /section\.setAttribute\('data-has-options', hidden \? '0' : '1'\)/, '思考滑条标记是否可用');
  assert.match(injectSource, /var fallbackLength = usageNumber\(official && \(official\.selectedLength \|\| official\.limit\)\);/,
    '档位表为空时退回当前窗口长度，新对话也能显示上下文窗口');
  assert.match(injectSource, /if \(fallbackLength > 0\) lengths = \[fallbackLength\];/, '补一档，滑条锁在这一档上');
  assert.match(injectSource, /host\.hidden = sliderOff && !conversationUsage\.configuring;/, '只有用户关掉这项才隐藏');
  assert.match(injectSource, /ctx\.hidden = ctxOff && !configuring;/, '可见性不再按档位表是否为空来判');
  assert.doesNotMatch(injectSource, /ctxEmpty/, '空档位表隐藏的死滑条规则已删除');
  assert.match(injectSource, /valueNode\.textContent = '—';/, '连窗口长度都拿不到时留一行只读占位');
  assert.match(injectSource, /think\.getAttribute\('data-has-options'\) === '0' && !configuring/, '思考滑条仍按模型是否支持思考来隐藏');
});

test('主题强调色铺到机器人入口、模型菜单与样式面板', () => {
  const source = slice('function usageAccentSoft(hex, alpha) {', 'function collapseUsageDetailIfIdle() {');
  const written = [];
  const makeNode = () => ({
    style: { setProperty(name, value) { written.push([this.owner, name, value]); } },
    setAttribute() {},
    querySelector() { return { setAttribute() {} }; },
  });
  const popover = makeNode();
  popover.style.owner = 'popover';
  const launcher = makeNode();
  launcher.style.owner = 'launcher';
  const menu = makeNode();
  menu.style.owner = 'menu';
  const config = makeNode();
  config.style.owner = 'config';
  const conversationUsage = { popover, launcher, modelMenu: menu, sliderConfig: config };
  const sandbox = {
    conversationUsage,
    USAGE_SLIDER_THEMES: [
      { key: 'codex', name: 'Codex', accent: '#10a37f', star: '#d1fae5', fill: 'linear-gradient(90deg,#0f766e,#10a37f)', energy: 'linear-gradient(90deg,#0f766e,#10a37f)', rail: 'linear-gradient(90deg,#064e3b,#10a37f)' },
      { key: 'claude', name: 'Claude', accent: '#d97757', star: '#ffedd5', fill: 'linear-gradient(90deg,#b45309,#d97757)', energy: 'linear-gradient(90deg,#b45309,#d97757)', rail: 'linear-gradient(90deg,#7c2d12,#d97757)' },
    ],
    wbsUsagePref() { return 'claude'; },
    document: {
      documentElement: { getAttribute() { return ''; }, className: '' },
      body: null,
      querySelectorAll() { return []; },
    },
    window: { getComputedStyle() { return { backgroundColor: '' }; } },
  };
  vm.createContext(sandbox);
  vm.runInContext(source + '\nthis.__apply = applyUsageSliderStyle;', sandbox, { filename: 'usage-theme.extracted.js' });
  sandbox.__apply();
  const find = (owner, name) => written.find((item) => item[0] === owner && item[1] === name);
  for (const owner of ['launcher', 'menu', 'config']) {
    assert.equal(find(owner, '--wbs-usage-accent')?.[2], '#d97757', `${owner} 使用当前主题强调色`);
    assert.equal(find(owner, '--wbs-slider-star')?.[2], '#ffedd5', `${owner} 使用当前主题星色`);
    assert.ok(find(owner, '--wbs-usage-accent-soft')?.[2].startsWith('rgba(217,119,87,'), `${owner} 拿到半透明强调色`);
  }
  // 浮层是唯一写全套变量的节点：胶囊填充、能量层、星色、光束、光晕都从这张表派生。
  assert.equal(find('popover', '--wbs-slider-star')?.[2], '#ffedd5', '浮层写入星色');
  assert.equal(find('popover', '--wbs-usage-accent')?.[2], '#d97757', '浮层自己拿强调色，不再由 CSS 按主题给');
  assert.match(find('popover', '--wbs-slider-fill')?.[2] || '', /#b45309/, '胶囊填充与主题表一致');
  assert.match(find('popover', '--wbs-slider-energy-bg')?.[2] || '', /#b45309/, '能量层与主题表一致');
  assert.match(find('popover', '--wbs-usage-theme-rail')?.[2] || '', /linear-gradient/, '顶部光束与主题表一致');
});

test('机器人入口的默认色跟随主题而非固定紫', () => {
  assert.match(daddyUiCss, /html \.wbs-usage-launcher\.wbs-usage-launcher \{[\s\S]{0,420}var\(--wbs-usage-accent/, '入口消费主题变量');
  assert.match(daddyUiCss, /html \.wbs-usage-unit\.is-live \{[\s\S]{0,260}var\(--wbs-usage-accent/, '进行中整块跟随主题');
  assert.doesNotMatch(daddyUiCss, /\.wbs-usage-launcher\.wbs-usage-launcher \{[^}]*#6b7280/, '入口不再写死中性灰');
});

test('标题栏三个图标同尺寸对齐，图钉不靠旋转', () => {
  const block = daddyUiCss.slice(
    daddyUiCss.indexOf('设置 / 图钉 / 复制共用一个 26px 方形图标盒'),
    daddyUiCss.indexOf('/* Robot entry'),
  );
  assert.ok(block.includes('flex: 0 0 26px'), '三个按钮同宽');
  assert.ok(block.includes('height: 26px'), '三个按钮同高');
  assert.ok(block.includes('align-items: center'), '按钮内部图标垂直居中');
  assert.ok(block.includes('line-height: 0'), '去掉行高带来的基线偏移');
  assert.ok(block.includes('grid-area: 1 / 1'), '复制图标两层叠在同一格');
  assert.match(daddyUiCss, /\.wbs-session-usage-title-actions \{[\s\S]{0,160}height: 26px/, '容器高度与按钮一致');
  assert.doesNotMatch(injectSource, /wbs-session-usage-pin\[aria-pressed="true"\] svg\{transform:rotate/, '图钉不再旋转');
});
