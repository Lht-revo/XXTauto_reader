// Service Worker（Chromium）/ Event Page（Firefox）：集中调度器。
// 顶层帧(frameId=0)=唯一面板；各 PDF iframe 帧=执行器。
// 同一时刻只激活一个 iframe 逐页阅读，读完自动切换到章节里的下一个 PDF；
// 整章读完后自动回到第 1 个重新开始（轮次 +1）；
// 与 popup.js / content.js 的 DEFAULTS 保持一致；随机偏移由内容脚本函数生成。
const DEFAULTS = { running: true, interval: 2000, turnMode: 'auto', loop: true };

// 跨浏览器 API 兼容层：Chromium 系用 chrome.*；Firefox 用 browser.*（原生 Promise）
const AR = (typeof browser !== 'undefined' && browser && browser.runtime &&
  typeof browser.runtime.getURL === 'function') ? browser : chrome;

/* ==================== 版本更新检查 ====================
 * 更新源仓库见下方 AR_REPO（格式 owner/repo）。
 * 发新版本的顺序：manifest.json 的 version 递增 → version.json 的 version/notes 同步 →
 * 运行 release.ps1 推 tag 和 Release。用户下次打开面板即会看到「可更新」。
 */
const AR_REPO = 'Lht-revo/XXTauto_reader';
// 只认 owner/repo 形态；用 startsWith 排除占位符，避免全局替换占位符时把正则本身也改掉
const AR_REPO_READY = /^[\w.-]+\/[\w.-]+$/.test(AR_REPO) && !/^YOUR_/i.test(AR_REPO);

const AR_UPDATE_KEY = 'ar_update';
const AR_UPDATE_TTL = 6 * 60 * 60 * 1000; // 6 小时内不重复联网
const AR_UPDATE_TIMEOUT = 6000;

// 三路镜像并发探测，取版本号最大者：raw 实时，jsDelivr/gcore 国内可达。
// 只要 raw 通就拿到最新；raw 被墙时用 CDN（可能有数小时缓存滞后，可接受）。
const AR_UPDATE_URLS = AR_REPO_READY ? [
  `https://raw.githubusercontent.com/${AR_REPO}/main/version.json`,
  `https://cdn.jsdelivr.net/gh/${AR_REPO}@main/version.json`,
  `https://gcore.jsdelivr.net/gh/${AR_REPO}@main/version.json`
] : [];

// 版本号比较：只按点分段数值比较，忽略非数字后缀（如 2.6.0-beta）
function arParseVer(v) {
  return String(v || '0').split('.').map((n) => parseInt(n, 10) || 0);
}
function arCmpVer(a, b) {
  const x = arParseVer(a), y = arParseVer(b);
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

async function arFetchJson(url, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || AR_UPDATE_TIMEOUT);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function arSetBadge(on) {
  try {
    if (!AR.action || !AR.action.setBadgeText) return;
    AR.action.setBadgeText({ text: on ? 'NEW' : '' });
    if (on) AR.action.setBadgeBackgroundColor({ color: '#e5484d' });
  } catch (_) { /* Firefox 旧版无 action 命名空间 */ }
}

// 检查更新并写入 storage.local.ar_update，返回完整状态
async function arCheckUpdate(force) {
  const current = AR.runtime.getManifest().version;

  if (!AR_REPO_READY) {
    const state = {
      checkedAt: Date.now(), current, latest: null, hasUpdate: false,
      notes: '', page: '', downloads: [], error: 'unconfigured'
    };
    await AR.storage.local.set({ [AR_UPDATE_KEY]: state });
    return state;
  }

  const cached = (await AR.storage.local.get(AR_UPDATE_KEY))[AR_UPDATE_KEY] || null;
  if (!force && cached && Date.now() - (cached.checkedAt || 0) < AR_UPDATE_TTL) return cached;

  const settled = await Promise.allSettled(AR_UPDATE_URLS.map((u) => arFetchJson(u)));
  const okList = settled
    .filter((r) => r.status === 'fulfilled' && r.value && r.value.version)
    .map((r) => r.value);
  const best = okList.sort((a, b) => arCmpVer(b.version, a.version))[0];

  let state;
  if (!best) {
    
    state = {
      checkedAt: Date.now(),
      current,
      latest: cached ? cached.latest : null,
      hasUpdate: cached ? !!cached.hasUpdate : false,
      notes: cached ? cached.notes : '',
      page: cached ? cached.page : '',
      downloads: cached ? cached.downloads : [],
      error: 'network'
    };
  } else {
    state = {
      checkedAt: Date.now(),
      current,
      latest: best.version,
      hasUpdate: arCmpVer(best.version, current) > 0,
      notes: best.notes || '',
      page: best.page || '',
      downloads: Array.isArray(best.downloads) ? best.downloads.filter(Boolean) : [],
      error: null
    };
  }

  await AR.storage.local.set({ [AR_UPDATE_KEY]: state });
  arSetBadge(state.hasUpdate);
  return state;
}

// 下载更新包：优先 downloads 
async function arDownloadUpdate(url, version) {
  if (!url) return { ok: false, error: '未配置下载地址' };
  const filename = 'chaoxing-auto-reader' + (version ? '-' + version : '') + '.zip';
  try {
    if (AR.downloads && AR.downloads.download) {
      const id = await AR.downloads.download({ url, filename, saveAs: false });
      return { ok: true, id, filename };
    }
  } catch (e) { /* 权限缺失或 URL 不可达 → 回退 */ }
  try {
    await AR.tabs.create({ url });
    return { ok: true, fallback: true, filename: '' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function arScheduleUpdateCheck() {
  try {
    AR.alarms.create('ar-update-check', { delayInMinutes: 1, periodInMinutes: 360 });
  } catch (_) { /* 无 alarms 权限时退化为仅打开面板时检查 */ }
}

AR.alarms.onAlarm.addListener((a) => {
  if (a && a.name === 'ar-update-check') arCheckUpdate(false);
});
AR.runtime.onStartup.addListener(() => {
  arScheduleUpdateCheck();
  arCheckUpdate(false);
});

const sessions = new Map(); // tabId -> session

// 运行态 epoch：每次 START/EXIT 自增，用于丢弃在途的 FRAME_READY 竞态消息
let runningEpoch = 0;
// 最近一次终止时刻：onUpdated 的自动恢复在此窗口内跳过，避免 EXIT 写入 storage 的竞态
let lastStopAt = 0;

// 帧失效判定阈值：一页停留最长约 6.5s，留足余量。超过该时长无任何上报，
// 视为该 PDF 已被关闭（iframe 销毁）或已被页面替换。
const STALE_MS = 12000;

// 新建会话默认 running=false：只有显式 START 或后台 storage 确认为运行时才置 true，
// 避免 Service Worker 重启（sessions 丢失）后新建会话把已终止的阅读“复活”。
function freshSession(running = false) {
  return {
    frames: [],          // [{frameId, pages, done, lastTs}]
    activeFrameId: null,
    activeSince: 0,
    index: 0, total: 0,
    round: 1,
    loop: true,
    running: !!running,
    finished: false
  };
}

// 帧是否已失效：不存在、已读完、或长时间无上报
function frameStale(f) {
  return !f || f.done || !f.lastTs || (Date.now() - f.lastTs > STALE_MS);
}
function getSession(tabId) {
  if (!sessions.has(tabId)) sessions.set(tabId, freshSession());
  return sessions.get(tabId);
}

function sendToFrame(tabId, frameId, msg) {
  if (frameId == null) return;
  try { AR.tabs.sendMessage(tabId, msg, { frameId }).catch(() => {}); }
  catch (_) { /* 帧尚未就绪 */ }
}

// 探活指定帧：iframe 已被销毁时 sendMessage 会立即 reject，据此判定该 PDF 已关闭，
// 立刻让位给新就绪的帧
function probeActive(tabId, frameId) {
  const dead = () => {
    const s = sessions.get(tabId);
    if (!s || s.activeFrameId !== frameId) return;
    const f = s.frames.find(x => x.frameId === frameId);
    if (f) { f.done = true; f.lastTs = 0; }
    s.activeFrameId = null;
    activateNext(tabId);
  };
  try {
    const p = AR.tabs.sendMessage(tabId, { type: 'PING' }, { frameId });
    if (p && typeof p.then === 'function') p.catch(dead);
  } catch (_) { dead(); }
}

function broadcastState(tabId) {
  const s = sessions.get(tabId);
  if (!s) return;
  const activeNo = s.activeFrameId == null
    ? 0
    : s.frames.findIndex(f => f.frameId === s.activeFrameId) + 1;
  sendToFrame(tabId, 0, {
    type: 'STATE',
    index: s.index, total: s.total, round: s.round,
    frameCount: s.frames.length, activeFrameNo: activeNo,
    loop: !!s.loop, running: s.running, finished: s.finished
  });
}

// 激活第一个未读完的 PDF 帧；全部读完时按循环设置决定重头或结束。
function activateNext(tabId) {
  const s = getSession(tabId);
  if (!s.running) return;
  const next = s.frames.find(f => !f.done);
  if (!next) {
    // 注意必须校验 frames 非空：队列为空时若继续走循环分支会无限递归。
    if (s.loop && s.frames.length) {
      s.frames.forEach(f => { f.done = false; });
      s.round += 1;
      s.index = 0;
      broadcastState(tabId);
      return activateNext(tabId);
    }
    s.activeFrameId = null;
    s.finished = true;
    s.frames.forEach(f => sendToFrame(tabId, f.frameId, { type: 'DEACTIVATE' }));
    broadcastState(tabId);
    return;
  }
  const now = Date.now();
  s.activeFrameId = next.frameId;
  s.activeSince = now;
  next.lastTs = now;
  s.index = 0;
  s.total = next.pages;
  s.finished = false;
  s.frames.forEach(f => {
    if (f.frameId !== next.frameId) sendToFrame(tabId, f.frameId, { type: 'DEACTIVATE' });
  });
  sendToFrame(tabId, next.frameId, { type: 'ACTIVATE' });
  broadcastState(tabId);
}

async function broadcastRunning(running) {
  runningEpoch += 1; // 使在途的 FRAME_READY 竞态消息失效
  if (!running) lastStopAt = Date.now();
  // storage 写入失败也要继续广播 TOGGLE，不能因为这一步异常导致终止消息发不出去
  try { await AR.storage.sync.set({ running }); } catch (_) { /* 降级：仍广播内存态 */ }
  const tabs = await AR.tabs.query({});
  for (const t of tabs) {
    if (!t.url || !/^https?:/.test(t.url)) continue;
    if (running) {
      sessions.set(t.id, freshSession(true));
    } else {
      const s = sessions.get(t.id);
      if (s) {
        s.running = false;
        s.frames.forEach(f => sendToFrame(t.id, f.frameId, { type: 'DEACTIVATE' }));
        s.frames = [];
        s.activeFrameId = null;
      }
      broadcastState(t.id);
    }
    try { await AR.tabs.sendMessage(t.id, { type: 'TOGGLE', running }); }
    catch (_) { /* 未注入或帧尚未就绪 */ }
  }
}

// FRAME_READY 以后台 storage.sync.running 为唯一权威，而非内容脚本可能过期的 cfg.running；
// 并校验 epoch，丢弃与 START/EXIT 并发到达的陈旧注册，避免终止后会话被“复活”。
async function handleFrameReady(msg, tabId, frameId) {
  const epoch = runningEpoch;
  let storedRunning;
  try { storedRunning = (await AR.storage.sync.get('running')).running; } catch (_) { storedRunning = undefined; }
  if (epoch !== runningEpoch) return; // 期间发生过 START/EXIT，丢弃本次注册
  const s = getSession(tabId);
  s.running = storedRunning === undefined ? (msg.running !== false) : (storedRunning !== false);
  s.loop = !!msg.loop;
  if (!s.running) { sendToFrame(tabId, frameId, { type: 'DEACTIVATE' }); return; }
  let f = s.frames.find(x => x.frameId === frameId);
  if (!f) { f = { frameId, pages: msg.pages, done: false, lastTs: Date.now() }; s.frames.push(f); }
  else {
    // 同一帧重新检测到任务点（例如用户关闭该 PDF 后重新打开）：必须复位 done，
    // 否则旧记录仍是「已读完」，新页数永远得不到激活。
    f.pages = msg.pages; f.done = false; f.lastTs = Date.now();
  }

  // 当前活动帧若已被关闭/超时，立即让位给这个新就绪的帧。
  // 这是「关闭一个 PDF 后打开另一个，识别不到页数」的直接修复点。
  if (s.activeFrameId != null && s.activeFrameId !== frameId) {
    const af = s.frames.find(x => x.frameId === s.activeFrameId);
    if (frameStale(af)) {
      if (af) af.done = true;
      s.activeFrameId = null;
    } else {
      // 活动帧看似仍在阅读，但也可能刚被用户关闭：探活一次，
      // 帧已销毁会立刻 reject，从而让位给这个新帧。
      probeActive(tabId, s.activeFrameId);
    }
  }

  if (s.activeFrameId == null) activateNext(tabId);
  else broadcastState(tabId);
}

AR.runtime.onInstalled.addListener(async () => {
  const cur = await AR.storage.sync.get(null);
  const patch = {};
  for (const [k, v] of Object.entries(DEFAULTS)) if (cur[k] === undefined) patch[k] = v;
  if (Object.keys(patch).length) await AR.storage.sync.set(patch);
});

// 安装/升级后立刻查一次，并挂上 6 小时定时器
AR.runtime.onInstalled.addListener(() => {
  arScheduleUpdateCheck();
  arCheckUpdate(true);
});

AR.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  // 面板主动检查更新（点击「检查更新」force=true 强制联网，打开面板时走 6 小时 TTL）
  if (msg.type === 'AR_CHECK_UPDATE') {
    arCheckUpdate(!!msg.force)
      .then((state) => { try { sendResponse({ ok: true, state }); } catch (_) {} })
      .catch((e) => { try { sendResponse({ ok: false, error: String(e) }); } catch (_) {} });
    return true;
  }

  // 面板点击「下载更新」
  if (msg.type === 'AR_DOWNLOAD_UPDATE') {
    arDownloadUpdate(msg.url, msg.version)
      .then((r) => { try { sendResponse(r); } catch (_) {} })
      .catch((e) => { try { sendResponse({ ok: false, error: String(e) }); } catch (_) {} });
    return true;
  }

  const tabId = sender.tab && sender.tab.id;
  const frameId = sender.frameId;

  if (msg.type === 'EXIT') { broadcastRunning(false).catch(() => {}); return; }
  if (msg.type === 'START') { broadcastRunning(true).catch(() => {}); return; }
  if (msg.type === 'STATUS') { AR.runtime.sendMessage(msg).catch(() => {}); return; }

  if (tabId == null) return;

  if (msg.type === 'FRAME_READY') {
    handleFrameReady(msg, tabId, frameId);
    return;
  }

  // 内容脚本主动上报「该帧已消失」（PDF 被关闭 / 节点被移除）
  if (msg.type === 'FRAME_GONE') {
    const s = sessions.get(tabId);
    if (!s) return;
    const idx = s.frames.findIndex(x => x.frameId === frameId);
    if (idx < 0) return;
    const wasActive = s.activeFrameId === frameId;
    s.frames[idx].done = true;
    s.frames[idx].lastTs = 0;
    if (wasActive) { s.activeFrameId = null; activateNext(tabId); }
    else broadcastState(tabId);
    return;
  }

  if (msg.type === 'PROGRESS') {
    const s = sessions.get(tabId);
    if (!s || frameId !== s.activeFrameId) return;
    const f = s.frames.find(x => x.frameId === frameId);
    if (f) f.lastTs = Date.now();
    s.index = msg.index;
    if (msg.total) s.total = msg.total;
    broadcastState(tabId);
    return;
  }

  if (msg.type === 'FRAME_DONE') {
    const s = sessions.get(tabId);
    if (!s) return;
    const f = s.frames.find(x => x.frameId === frameId);
    if (f) { f.done = true; f.lastTs = 0; }
    sendToFrame(tabId, frameId, { type: 'DEACTIVATE' });
    // 关键修复：即使该帧不是当前 activeFrameId 也不能直接丢弃。
    // 之前 `frameId !== s.activeFrameId` 直接 return，导致「读到末尾的帧发了 DONE 但
    // activeFrameId 已被改走」时，DONE 被吞、队列不推进 → 长时间无心跳空档。
    if (frameId === s.activeFrameId) {
      s.activeFrameId = null;
      activateNext(tabId);
    } else {
      // 非活动帧完成：若活动帧已僵死/不存在，也触发切换，避免队列卡住
      const af = s.frames.find(x => x.frameId === s.activeFrameId);
      if (frameStale(af)) { s.activeFrameId = null; activateNext(tabId); }
      else broadcastState(tabId);
    }
    return;
  }

  if (msg.type === 'GET_STATE') { broadcastState(tabId); return; }

});

AR.tabs.onRemoved.addListener((tabId) => sessions.delete(tabId));

// 兜底看门狗：活动帧在激活后长时间完全没有上报（如帧刚就绪即被关闭、或 iframe 被销毁
// 时未能发出 FRAME_GONE），主动释放并切换到下一个，避免整章调度僵死。
// 只处理「从未上报过进度」的帧，正常阅读中的帧不会受影响（即使后台限流导致上报变慢）。
setInterval(() => {
  const now = Date.now();
  sessions.forEach((s, tabId) => {
    if (!s.running) return;
    const f = s.frames.find(x => x.frameId === s.activeFrameId);
    // 无活动帧但有就绪帧：直接激活一个，避免队列整体僵死
    if (s.activeFrameId == null) {
      if (s.frames.length) activateNext(tabId);
      return;
    }
    if (!f) { s.activeFrameId = null; activateNext(tabId); return; }
    // 两种僵死都处理：①从未上报过进度 ②曾上报但长时间不再更新（读末尾卡住的典型）
    const neverReported = f.lastTs === s.activeSince;
    const idleTooLong = now - f.lastTs > STALE_MS * 3;
    if ((neverReported && now - s.activeSince > STALE_MS * 2) || idleTooLong) {
      f.done = true;
      f.lastTs = 0;
      s.activeFrameId = null;
      activateNext(tabId);
    }
  });
}, 5000);

// 页面刷新/导航后按全局配置恢复。
AR.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  if (!tab.url || !/^https?:/.test(tab.url)) return;
  // 刚终止的抑制窗口：避免 EXIT 的 storage 写入尚未完成时被页面加载事件抢先恢复
  if (Date.now() - lastStopAt < 2000) return;
  const cfg = await AR.storage.sync.get(null);
  if (Date.now() - lastStopAt < 2000) return;
  if (cfg.running) {
    try { await AR.tabs.sendMessage(tabId, { type: 'TOGGLE', running: true }); }
    catch (_) { /* 帧尚未就绪，内容脚本初始化时会自行按配置注册 */ }
  }
});
