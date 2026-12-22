// background.js — 按 frameId 维护 PDF 队列，同一时刻只激活一个帧
const DEFAULTS = { running: true, interval: 2000, turnMode: 'auto', loop: true };

const AR = (typeof browser !== 'undefined' && browser && browser.runtime &&
  typeof browser.runtime.getURL === 'function') ? browser : chrome;

const AR_REPO = 'Lht-revo/XXTauto_reader';

const AR_REPO_READY = /^[\w.-]+\/[\w.-]+$/.test(AR_REPO) && !/^YOUR_/i.test(AR_REPO);

const AR_UPDATE_KEY = 'ar_update';
const AR_UPDATE_TTL = 6 * 60 * 60 * 1000;
const AR_UPDATE_TIMEOUT = 6000;

const AR_UPDATE_URLS = AR_REPO_READY ? [
  `https://raw.githubusercontent.com/${AR_REPO}/main/version.json`,
  `https://cdn.jsdelivr.net/gh/${AR_REPO}@main/version.json`,
  `https://gcore.jsdelivr.net/gh/${AR_REPO}@main/version.json`
] : [];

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
  } catch (_) {  }
}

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

async function arDownloadUpdate(url, version) {
  if (!url) return { ok: false, error: '未配置下载地址' };
  const filename = 'chaoxing-auto-reader' + (version ? '-' + version : '') + '.zip';
  try {
    if (AR.downloads && AR.downloads.download) {
      const id = await AR.downloads.download({ url, filename, saveAs: false });
      return { ok: true, id, filename };
    }
  } catch (e) {  }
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
  } catch (_) {  }
}

AR.alarms.onAlarm.addListener((a) => {
  if (a && a.name === 'ar-update-check') arCheckUpdate(false);
});
AR.runtime.onStartup.addListener(() => {
  arScheduleUpdateCheck();
  arCheckUpdate(false);
});

const sessions = new Map();

let runningEpoch = 0;

let lastStopAt = 0;

const STALE_MS = 12000;

function freshSession(running = false) {
  return {
    frames: [],
    activeFrameId: null,
    activeSince: 0,
    index: 0, total: 0,
    round: 1,
    loop: true,
    running: !!running,
    finished: false,
    pendingRestart: false
  };
}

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
  catch (_) {  }
}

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

function activateNext(tabId) {
  const s = getSession(tabId);
  if (!s.running) return;
  const next = s.frames.find(f => !f.done);
  if (!next) {

    if (s.loop && s.frames.length) {
      s.frames.forEach(f => { f.done = false; });
      s.round += 1;
      s.index = 0;
      s.pendingRestart = true;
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
  const restart = !!s.pendingRestart;
  s.pendingRestart = false;
  sendToFrame(tabId, next.frameId, { type: 'ACTIVATE', restart });
  broadcastState(tabId);
}

async function broadcastRunning(running) {
  runningEpoch += 1;
  if (!running) lastStopAt = Date.now();

  try { await AR.storage.sync.set({ running }); } catch (_) {  }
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
    catch (_) {  }
  }
}

async function handleFrameReady(msg, tabId, frameId) {
  const epoch = runningEpoch;
  let storedRunning;
  try { storedRunning = (await AR.storage.sync.get('running')).running; } catch (_) { storedRunning = undefined; }
  if (epoch !== runningEpoch) return;
  const s = getSession(tabId);
  s.running = storedRunning === undefined ? (msg.running !== false) : (storedRunning !== false);
  s.loop = !!msg.loop;
  if (!s.running) { sendToFrame(tabId, frameId, { type: 'DEACTIVATE' }); return; }
  let f = s.frames.find(x => x.frameId === frameId);
  if (!f) { f = { frameId, pages: msg.pages, done: false, lastTs: Date.now() }; s.frames.push(f); }
  else {

    f.pages = msg.pages; f.done = false; f.lastTs = Date.now();
  }

  if (s.activeFrameId != null && s.activeFrameId !== frameId) {
    const af = s.frames.find(x => x.frameId === s.activeFrameId);
    if (frameStale(af)) {
      if (af) af.done = true;
      s.activeFrameId = null;
    } else {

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

AR.runtime.onInstalled.addListener(() => {
  arScheduleUpdateCheck();
  arCheckUpdate(true);
});

AR.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  if (msg.type === 'AR_CHECK_UPDATE') {
    arCheckUpdate(!!msg.force)
      .then((state) => { try { sendResponse({ ok: true, state }); } catch (_) {} })
      .catch((e) => { try { sendResponse({ ok: false, error: String(e) }); } catch (_) {} });
    return true;
  }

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

  if (msg.type === 'CHECK_ACTIVE') {
    const s = sessions.get(tabId);
    const ok = !!(s && s.running && s.activeFrameId === frameId);
    try { sendResponse(ok); } catch (_) {}
    return;
  }

  if (msg.type === 'FRAME_READY') {
    handleFrameReady(msg, tabId, frameId);
    return;
  }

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

    if (frameId === s.activeFrameId) {
      s.activeFrameId = null;
      activateNext(tabId);
    } else {

      const af = s.frames.find(x => x.frameId === s.activeFrameId);
      if (frameStale(af)) { s.activeFrameId = null; activateNext(tabId); }
      else broadcastState(tabId);
    }
    return;
  }

  if (msg.type === 'GET_STATE') { broadcastState(tabId); return; }

});

AR.tabs.onRemoved.addListener((tabId) => sessions.delete(tabId));

setInterval(() => {
  const now = Date.now();
  sessions.forEach((s, tabId) => {
    if (!s.running) return;
    const f = s.frames.find(x => x.frameId === s.activeFrameId);

    if (s.activeFrameId == null) {
      if (s.frames.length) activateNext(tabId);
      return;
    }
    if (!f) { s.activeFrameId = null; activateNext(tabId); return; }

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

AR.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  if (!tab.url || !/^https?:/.test(tab.url)) return;

  if (Date.now() - lastStopAt < 2000) return;
  const cfg = await AR.storage.sync.get(null);
  if (Date.now() - lastStopAt < 2000) return;
  if (cfg.running) {
    try { await AR.tabs.sendMessage(tabId, { type: 'TOGGLE', running: true }); }
    catch (_) {  }
  }
});
