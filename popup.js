const $ = (id) => document.getElementById(id);

// 跨浏览器 API 兼容层：Chromium 系用 chrome.*；Firefox 用 browser.*（原生 Promise）
const AR = (typeof browser !== 'undefined' && browser && browser.runtime &&
  typeof browser.runtime.getURL === 'function') ? browser : chrome;

// 与 content.js / background.js 的 DEFAULTS 保持一致
// 随机偏移由 content.js 的 randomOffset() 函数生成，不在面板配置；
// loop 固定开启（只提示、不设开关），并强制写回以覆盖旧版本的 false 配置
const DEFAULTS = { running: true, interval: 2000, turnMode: 'auto', loop: true };

async function load() {
  const cfg = { ...DEFAULTS, ...(await AR.storage.sync.get(null)) };
  // 旧版本可能保存过 loop=false，这里统一纠正为开启
  if (!cfg.loop) { cfg.loop = true; await save({ loop: true }); }
  // v2.6.5 迁移：旧默认基准 1500ms → 2000ms
  if (Number(cfg.interval) === 1500) { cfg.interval = DEFAULTS.interval; await save({ interval: DEFAULTS.interval }); }
  $('interval').value = cfg.interval;
  setRunningUI(cfg.running);
}

function setRunningUI(running) {
  $('toggle').textContent = running ? '终止自动阅读（退出插件）' : '启动自动阅读';
  $('toggle').className = running ? 'on' : 'off';
}

async function save(patch) { await AR.storage.sync.set(patch); }

async function sendToContent(msg) {
  const [tab] = await AR.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  try { await AR.tabs.sendMessage(tab.id, msg); }
  catch (e) { setStatus('当前页面未注入，请刷新后重试', 'warn'); }
}

function setStatus(text, level = 'info') {
  $('status').textContent = '状态：' + text;
  $('status').className = 'status level-' + level;
}

$('toggle').addEventListener('click', async () => {
  // 与 load() 同源：合并 DEFAULTS 后再取反，避免 storage 缺 running 键时把“终止”点成 START
  const cfg = { ...DEFAULTS, ...(await AR.storage.sync.get(null)) };
  const running = !cfg.running;
  AR.runtime.sendMessage({ type: running ? 'START' : 'EXIT' }).catch(() => {});
  setRunningUI(running);
  setStatus(running ? '已启动，检测中…' : '已终止插件运行', running ? 'ok' : 'warn');
});

$('interval').addEventListener('change', async (e) => {
  const v = Math.max(200, Number(e.target.value) || DEFAULTS.interval);
  e.target.value = v;
  await save({ interval: v });
  await sendToContent({ type: 'CONFIG' });
});

$('clear').addEventListener('click', async () => {
  await AR.storage.sync.clear();
  await AR.storage.sync.set(DEFAULTS);
  await load();
  await sendToContent({ type: 'CONFIG' });
  setStatus('已恢复默认配置', 'info');
});

AR.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'STATUS') setStatus(msg.text, msg.level || 'info');
  if (msg.type === 'RUNTIME_CHANGED' && typeof msg.running === 'boolean') setRunningUI(msg.running);
  if (msg.type === 'AR_UPDATE_STATE') renderUpdate(msg.state);
});

/* ==================== 版本更新提示 ====================
 * 数据源是 background.js 写入的 storage.local.ar_update，面板本身不联网，
 * 打开即渲染缓存，缓存超过 30 分钟再后台刷新，避免面板卡住。
 */
const UPDATE_KEY = 'ar_update';

let updState = null;
let checking = false;

function ago(ts) {
  if (!ts) return '';
  const d = Date.now() - ts;
  if (d < 60 * 1000) return '刚刚';
  if (d < 3600 * 1000) return Math.floor(d / 60000) + ' 分钟前';
  if (d < 86400 * 1000) return Math.floor(d / 3600000) + ' 小时前';
  return Math.floor(d / 86400000) + ' 天前';
}

// 用当前运行版本判断，避免刚覆盖更新后仍提示旧版本
function verGt(a, b) {
  const x = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const y = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

function updTip(text, isErr) {
  const el = $('upd-tip');
  el.hidden = !text;
  el.textContent = text || '';
  el.className = 'upd-tip' + (isErr ? ' err' : '');
}

function renderUpdate(state) {
  updState = state || null;
  $('ver').textContent = 'v' + AR.runtime.getManifest().version;
  if (!state) return;

  const box = $('update');
  const tag = $('upd-tag');
  const title = $('upd-title');
  const notes = $('upd-notes');
  const actions = $('upd-actions');
  const dl = $('upd-download');
  const page = $('upd-page');

  box.hidden = false;
  box.className = 'upd';

  
  if (state.error === 'unconfigured') {
    box.className = 'upd is-err';
    tag.textContent = '未配置';
    title.textContent = '更新源未设置';
    notes.textContent = '把 background.js 顶部的 AR_REPO 改成 owner/repo，并同步 version.json 里的链接。';
    actions.hidden = true;
    return;
  }

  // 2) 联网失败且没有历史结果
  if (state.error === 'network' && !state.latest) {
    box.className = 'upd is-err';
    tag.textContent = '离线';
    title.textContent = '检查更新失败';
    notes.textContent = 'GitHub 不可达，稍后重试或直接打开发布页。';
    actions.hidden = true;
    return;
  }

  // 3) 有新版本
  const live = AR.runtime.getManifest().version;
  if (state.latest && verGt(state.latest, live)) {
    tag.textContent = '可更新';
    title.textContent = 'v' + state.latest + '（当前 v' + live + '）';
    notes.textContent = state.notes || '建议更新到最新版本。';
    actions.hidden = false;
    dl.hidden = false;
    dl.disabled = false;
    dl.textContent = '下载更新';
    page.hidden = !state.page;
    return;
  }

  // 4) 已是最新
  box.className = 'upd is-ok';
  tag.textContent = '最新';
  title.textContent = 'v' + live + ' 已是最新';
  notes.textContent = state.checkedAt ? '检查于 ' + ago(state.checkedAt) : '';
  actions.hidden = true;
}

async function runUpdateCheck(force) {
  if (checking) return;
  checking = true;
  const btn = $('upd-check');
  const label = btn.textContent;
  btn.textContent = '检查中…';
  btn.disabled = true;
  try {
    const res = await AR.runtime.sendMessage({ type: 'AR_CHECK_UPDATE', force: !!force });
    if (res && res.state) renderUpdate(res.state);
  } catch (e) { /* 后台未就绪，保留缓存展示 */ }
  btn.textContent = label;
  btn.disabled = false;
  checking = false;
}

async function initUpdate() {
  $('ver').textContent = 'v' + AR.runtime.getManifest().version;
  try {
    const got = await AR.storage.local.get(UPDATE_KEY);
    const st = got[UPDATE_KEY] || null;
    if (st) renderUpdate(st);
    // 打开面板即问一次；是否真联网由后台的 6 小时 TTL 决定
    runUpdateCheck(false);
  } catch (e) { /* ignore */ }
}

$('upd-check').addEventListener('click', () => runUpdateCheck(true));

$('upd-page').addEventListener('click', () => {
  const url = updState && updState.page;
  if (url) AR.tabs.create({ url }).catch(() => {});
});

$('upd-download').addEventListener('click', async () => {
  const st = updState;
  const url = st && st.downloads && st.downloads[0];
  if (!url) { updTip('未配置下载地址，请点「发布页」手动下载。', true); return; }

  const btn = $('upd-download');
  btn.disabled = true;
  btn.textContent = '下载中…';
  try {
    const res = await AR.runtime.sendMessage({ type: 'AR_DOWNLOAD_UPDATE', url, version: st.latest });
    if (res && res.ok) {
      btn.textContent = '已开始下载';
      updTip(
        (res.filename ? '已保存到下载目录：' + res.filename : '已在新标签页打开下载') +
        '\n更新步骤：解压覆盖插件文件夹 → 打开扩展管理页 → 点「重新加载」→ 刷新学习通页面。',
        false
      );
    } else {
      btn.disabled = false;
      btn.textContent = '重试下载';
      updTip('下载失败：' + ((res && res.error) || '未知错误') + '\n可点「发布页」手动下载。', true);
    }
  } catch (e) {
    btn.disabled = false;
    btn.textContent = '重试下载';
    updTip('下载失败：' + String((e && e.message) || e), true);
  }
});

AR.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[UPDATE_KEY]) renderUpdate(changes[UPDATE_KEY].newValue);
});

load();
initUpdate();
