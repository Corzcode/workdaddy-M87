'use strict';

// 设置面板跨产品一致性守卫。
//
// 历史缺陷：主题页把「低负载模式」卡片拼在了 `(codeBuddyTheme ? '' : ...)` 的
// else 分支里。CodeDaddy（nativeComposer=true）取到空字符串，整块低负载开关
// 直接从面板消失，而版本号、品牌名都正常，肉眼很难发现是拼接作用域问题。
//
// 这里直接执行 buildThemePane 的拼接逻辑（用最小的 DOM 替身），分别以
// WorkDaddy / CodeDaddy 两种能力跑一遍，锁定：
//   1. 低负载模式两种产品都必须渲染；
//   2. 头像、壁纸、接管主题只在 WorkDaddy 出现；
//   3. CodeDaddy 用原生主题卡，且不会渲染壁纸/文字阴影。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function buildThemePaneSource() {
  const start = injectSource.indexOf('function buildThemePane()');
  assert.notEqual(start, -1, '找不到 buildThemePane');
  const end = injectSource.indexOf('function buildEnhancePane()', start);
  assert.notEqual(end, -1, '找不到 buildThemePane 的结束位置');
  return injectSource.slice(start, end);
}

// 能力取自 profiles.js 矩阵：WorkDaddy（workbuddy-cn）与 CodeDaddy（codebuddy-cn）。
// 断言必须由能力项驱动，不能再用 nativeComposer 三元把「CodeDaddy 没有头像卡」
// 这种未登记差异固化下来；头像库是否出现只由 avatarLibrary 决定。
const WORKBUDDY_CAPS = {
  nativeComposer: false,
  videoWallpaper: true,
  hostScrollbar: 'webkit',
  avatarLibrary: true,
};
const CODEDADDY_CAPS = {
  nativeComposer: true,
  videoWallpaper: false,
  hostScrollbar: 'vscode',
  avatarLibrary: false,
};

function renderThemePane(caps) {
  const sandbox = {
    CAPS: caps,
    WBS_BRAND: caps.nativeComposer ? 'CodeDaddy' : 'WorkDaddy',
    themePane: {
      dataset: {},
      innerHTML: '',
    },
    wireThemePane() {},
    applyAvatar() {},
    esc: (value) => String(value),
    escAttr: (value) => String(value),
    toast() {},
    root: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(
    buildThemePaneSource() + '\nbuildThemePane();',
    sandbox,
    { filename: 'buildThemePane.extracted.js' }
  );
  return sandbox.themePane.innerHTML;
}

test('低负载模式在 WorkDaddy 与 CodeDaddy 都必须渲染出来', () => {
  for (const [label, caps] of [['WorkDaddy', WORKBUDDY_CAPS], ['CodeDaddy', CODEDADDY_CAPS]]) {
    const html = renderThemePane(caps);
    assert.match(html, /class="wbs-pcard wbs-lite-card"/, `${label} 缺少低负载卡片`);
    assert.match(html, /id="wbs-lite-mode"/, `${label} 缺少低负载开关`);
    assert.match(html, /id="wbs-lite-help"/, `${label} 缺少低负载说明`);
    // 四个产品共用同一句说明，且标题右侧不再挂提示小字。
    assert.match(html, /关闭毛玻璃，动画与视频壁纸，后台轮询降低频率/, `${label} 低负载文案必须与其他产品一致`);
    assert.doesNotMatch(html, /多会话并行或内存紧张时开启/, `${label} 不应再出现旧的提示小字`);
  }
});

test('头像与壁纸由 avatarLibrary / videoWallpaper 能力决定，CodeDaddy 不渲染接管主题', () => {
  const workbuddy = renderThemePane(WORKBUDDY_CAPS);
  assert.match(workbuddy, /wbs-avatar-card/);
  assert.match(workbuddy, /id="wbs-theme-takeover"/);
  assert.match(workbuddy, /id="wbs-wallpaper-card"/);

  const codebuddy = renderThemePane(CODEDADDY_CAPS);
  assert.doesNotMatch(codebuddy, /wbs-avatar-card/, 'CodeDaddy 使用宿主头像，不能出现 WorkDaddy 头像卡');
  assert.doesNotMatch(codebuddy, /id="wbs-theme-takeover"/, 'CodeDaddy 必须跟随宿主主题，不能出现接管开关');
  assert.doesNotMatch(codebuddy, /id="wbs-wallpaper-card"/, 'CodeDaddy 不提供 WorkDaddy 壁纸');
  assert.doesNotMatch(codebuddy, /id="wbs-text-shadow-card"/, '文字阴影依赖壁纸，CodeDaddy 不提供');
  assert.match(codebuddy, /id="wbs-native-theme-card"/, 'CodeDaddy 要用原生主题卡');
  // 悬浮机器人两个产品都要有
  assert.match(codebuddy, /wbs-fab-settings/);
  assert.match(workbuddy, /wbs-fab-settings/);
});

test('头像卡只由 avatarLibrary 决定，不跟随 nativeComposer', () => {
  // 曾经头像卡被塞进 `codeBuddyTheme ? '' : ...` 的三元分支，CodeDaddy 静默丢卡，
  // 而矩阵里没有对应能力项。现在必须只看 avatarLibrary。
  const withLibrary = renderThemePane({ ...CODEDADDY_CAPS, avatarLibrary: true });
  assert.match(withLibrary, /wbs-avatar-card/, 'avatarLibrary=true 必须渲染头像卡，与是否有原生输入框无关');
  const withoutLibrary = renderThemePane({ ...WORKBUDDY_CAPS, avatarLibrary: false });
  assert.doesNotMatch(withoutLibrary, /wbs-avatar-card/, 'avatarLibrary=false 不能渲染头像卡');
});

test('主题页拼接必须保留分块变量，避免共用卡片再次被三元分支吞掉', () => {
  const source = buildThemePaneSource();
  assert.match(source, /var avatarCard =/, '头像卡要独立成块');
  assert.match(source, /var fabCard =/, '悬浮机器人卡要独立成块');
  assert.match(source, /var themeCard =/, '主题卡要独立成块');
  assert.match(source, /var wallpaperCard =/, '壁纸卡要独立成块');
  assert.match(source, /var usageCard =/, '会话用量卡要独立成块');
  assert.match(source, /var panelCard =/, '面板外观卡要独立成块');
  assert.match(source, /var liteCard =/, '低负载卡要独立成块');
  assert.match(
    source,
    /themePane\.innerHTML = avatarCard \+ fabCard \+ themeCard \+ wallpaperCard \+ usageCard \+ panelCard \+ liteCard;/,
    '最终拼接必须无条件包含 usageCard / panelCard / liteCard'
  );
});

test('四个产品共用同一套 Tab，入口不按产品能力隐藏', () => {
  const tabs = ['account', 'theme', 'sessions', 'models', 'enhance', 'automations', 'pc', 'about'];
  const first = injectSource.indexOf('data-tab="account"');
  const last = injectSource.indexOf('data-tab="about"');
  assert.ok(first !== -1 && last > first, '找不到 Tab 定义');
  const tabMarkup = injectSource.slice(first, last);
  assert.doesNotMatch(tabMarkup, /CAPS\.nativeComposer|codeBuddyTheme/, 'Tab 不能按产品能力增删');
  for (const tab of tabs) {
    assert.match(injectSource, new RegExp(`data-tab="${tab}"`), `缺少 ${tab} Tab`);
  }
  // 懒加载 Tab 必须有 pane 与 builder 成对登记，否则切过去会空白。
  const panes = {
    theme: ['themePane', 'buildThemePane'],
    sessions: ['sessionsPane', 'buildSessionsPane'],
    models: ['modelsPane', 'buildModelsPane'],
    enhance: ['enhancePane', 'buildEnhancePane'],
    automations: ['automationPane', 'buildAutomationPane'],
    pc: ['pcPane', 'buildPcPane'],
    about: ['aboutPane', 'buildAboutPane'],
  };
  for (const [name, [pane, builder]] of Object.entries(panes)) {
    assert.match(injectSource, new RegExp(`${name}: ${pane},`), `${name} 未登记 pane`);
    assert.match(injectSource, new RegExp(`${name}: ${builder},`), `${name} 未登记构建函数`);
    assert.match(injectSource, new RegExp(`function ${builder}\\(\\)`), `${builder} 未定义`);
  }
});

test('低负载开关的接线与持久化不依赖主题接管', () => {
  // 开关接线不依赖主题接管：主题页里的 #wbs-lite-mode 在两个产品都存在。
  assert.match(injectSource, /var liteSwitch = themePane\.querySelector\('#wbs-lite-mode'\);/);
  assert.match(injectSource, /liteSwitch\.addEventListener\('change', function \(\) \{ setLiteMode\(this\.checked\); \}\);/);
  // 状态写 localStorage，并靠 storage 事件跨窗口同步。
  assert.match(injectSource, /localStorage\.setItem\(WBS_LITE_MODE_KEY/);
  // 监听挂到可引用句柄上：匿名函数无法移除，重复注入会叠加 N 份回调。
  assert.match(injectSource, /window\.__wbsLiteStorageHandler = function \(event\) \{/);
  assert.match(injectSource, /window\.addEventListener\('storage', window\.__wbsLiteStorageHandler\)/);
  // 降级样式挂在 html[data-wbs-lite]，与宿主主题无关。
  assert.match(injectSource, /html\[data-wbs-lite="1"\]/);
});
