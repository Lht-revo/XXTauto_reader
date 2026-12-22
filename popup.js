// popup.js — 工具栏设置面板
const $ = (id) => document.getElementById(id);

const AR = (typeof browser !== 'undefined' && browser && browser.runtime &&
  typeof browser.runtime.getURL === 'function') ? browser : chrome;

const DEFAULTS = { running: true, interval: 2000, turnMode: 'auto', loop: true };

async function load() {
  const stored = await AR.storage.sync.get(null);
  const cfg = { ...DEFAULTS, ...stored };

  if (!cfg.loop) { cfg.loop = true; await save({ loop: true }); }

  if (!stored.intervalMigrated) {
    if (Number(cfg.interval) === 1500) { cfg.interval = DEFAULTS.interval; await save({ interval: DEFAULTS.interval }); }
    await save({ intervalMigrated: true });
  }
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

  if (state.error === 'network' && !state.latest) {
    box.className = 'upd is-err';
    tag.textContent = '离线';
    title.textContent = '检查更新失败';
    notes.textContent = 'GitHub 不可达，稍后重试或直接打开发布页。';
    actions.hidden = true;
    return;
  }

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
  } catch (e) {  }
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

    runUpdateCheck(false);
  } catch (e) {  }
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
