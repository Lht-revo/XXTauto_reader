// content.js — 运行于所有帧：顶层帧负责面板与计时，PDF iframe 负责检测与仿真翻页
(() => {
  'use strict';
  if (window.__arLoaded) return;
  window.__arLoaded = true;

  const AR = (typeof browser !== 'undefined' && browser && browser.runtime &&
    typeof browser.runtime.getURL === 'function') ? browser : chrome;

  const DEFAULTS = { running: true, interval: 2000, turnMode: 'auto', loop: true };
  let cfg = { ...DEFAULTS };

  const PDF_PAGE_SELECTORS = [
    '.pdfViewer .page',
    '.pdfViewer .pdfPage',
    '#pdfContainer .page',
    '.pdfBox .page',
    '.pdf-page',
    '.page-container',
    'div[data-page]',
    'div[data-page-number]',
    '.page[data-page-number]',
    'li[id^="page"]'
  ];

  const IMAGE_PAGE_SELECTORS = [
    'li[id^="anchor"]',
    '.fileBox > ul > li',
    '#imgBox > ul > li',
    '#pdfContent li',
    'img[src*="clksdk.com"]'
  ];

  const READER_HINTS = [
    '#pdfContainer', '.pdfBox', '.pdfViewer', '#pdfContent',
    '#pdfViewport', '#imgBox', '.fileBox', '#docContainer',
    '.textLayer', '#viewer', '.pdfViewer'
  ];

  const TEXT_LAYER_SELECTOR = '.textLayer';

  const NEXT_SELECTORS = [
    '#next', '.next', '.nextPage', '.page-next', '.pdf-next',
    'a[title*="下一页"]', 'button[title*="下一页"]',
    '[class*="nextPage"]', '[class*="pageNext"]', '[aria-label*="下一页"]'
  ];
  const HIDE_TIP = '已切换标签或最小化：学习通埋点此时不计时长，请保持窗口在前台。';

  function log(...a) { console.log('[AutoReader]', ...a); }
  function status(text, level = 'info') {
    AR.runtime.sendMessage({ type: 'STATUS', text, level }).catch(() => {});
    log(text);
  }
  async function refreshCfg() {
    const stored = await AR.storage.sync.get(null);
    cfg = { ...DEFAULTS, ...stored };

    if (!stored.intervalMigrated) {
      if (Number(cfg.interval) === 1500) {
        cfg.interval = DEFAULTS.interval;
        AR.storage.sync.set({ interval: DEFAULTS.interval }).catch(() => {});
      }
      AR.storage.sync.set({ intervalMigrated: true }).catch(() => {});
    }
  }
  function isTop() { return window === window.top; }

  function randomOffset() {
    return 1000 + Math.floor(Math.random() * 2001);
  }

  function perPage() {
    const base = Math.max(200, Number(cfg.interval) || DEFAULTS.interval);
    const offset = randomOffset();
    const ms = Math.max(200, base + offset);
    log(`本页停留 ${ms}ms（基准 ${base} + 随机偏移 ${offset}）`);
    return ms;
  }

  function turnMode() { return 'auto'; }
  function fmtClock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }

  function injectProbe() {
    if (document.getElementById('__ar_probe')) return;
    const s = document.createElement('script');
    s.id = '__ar_probe';
    s.src = AR.runtime.getURL('page.js');
    (document.head || document.documentElement).appendChild(s);
  }
  window.addEventListener('message', (e) => {
    if (e.data && e.data.__ar === 'AR_REPORT') {
      log('上报请求：', e.data.kind, e.data.method, e.data.url.slice(0, 160));
    }
  });
  injectProbe();

  if (isTop()) {
    const ui = {
      index: 0, total: 0, round: 1,
      frameCount: 0, activeNo: 0,
      loop: true, finished: false, running: true,
      stopped: false,

      accumMs: 0, segStart: null, panel: null
    };
    function elapsedMs() {
      return ui.accumMs + (ui.segStart != null ? Date.now() - ui.segStart : 0);
    }

    function setReading(active) {
      if (active && ui.segStart == null) ui.segStart = Date.now();
      else if (!active && ui.segStart != null) {
        ui.accumMs += Date.now() - ui.segStart;
        ui.segStart = null;
      }
    }

    const keepAlive = { active: false };
    let wakeLockSentinel = null;
    let wakeLockWanted = false;
    async function acquireScreenLock() {
      wakeLockWanted = true;
      if (wakeLockSentinel || !('wakeLock' in navigator)) return;
      try {
        const sentinel = await navigator.wakeLock.request('screen');

        if (!wakeLockWanted) { try { sentinel.release(); } catch (_) {} return; }
        wakeLockSentinel = sentinel;
        sentinel.addEventListener('release', () => {

          if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
          if (wakeLockWanted && !document.hidden) acquireScreenLock();
        });
      } catch (_) {  }
    }
    function releaseScreenLock() {
      wakeLockWanted = false;
      const s = wakeLockSentinel;
      wakeLockSentinel = null;
      if (s) { try { s.release().catch(() => {}); } catch (_) {} }
    }
    function startKeepAlive() {
      if (keepAlive.active) return;
      keepAlive.active = true;
      acquireScreenLock();
    }
    function stopKeepAlive() {
      if (!keepAlive.active) return;
      keepAlive.active = false;
      releaseScreenLock();
    }

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && keepAlive.active) acquireScreenLock();
    });

    function makeDraggable(el, handle) {
      let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
      handle.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('button, input, label, a')) return;
        dragging = true;
        const r = el.getBoundingClientRect();
        ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
        el.style.right = 'auto'; el.style.bottom = 'auto';
        el.style.left = ox + 'px'; el.style.top = oy + 'px';
        e.preventDefault();
      });
      document.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        el.style.left = Math.max(0, ox + e.clientX - sx) + 'px';
        el.style.top = Math.max(0, oy + e.clientY - sy) + 'px';
      });
      document.addEventListener('mouseup', () => { dragging = false; });
    }

    function ensurePanel() {
      if (ui.panel) { ui.panel.hidden = false; return ui.panel; }
      const existing = document.querySelector('.ar-panel');
      if (existing) { ui.panel = existing; existing.hidden = false; return existing; }
      const el = document.createElement('div');
      el.className = 'ar-panel';
      el.innerHTML =
        '<div class="ar-head">' +
          '<span class="ar-grip">⠿</span>' +
          '<span class="ar-title">自动阅读</span>' +
          '<span class="ar-state">待机</span>' +
          '<button class="ar-fold" type="button" title="折叠/展开">−</button>' +
        '</div>' +
        '<div class="ar-body">' +
          '<div class="ar-warn" hidden>' + HIDE_TIP + '</div>' +
          '<div class="ar-prog-row"><span class="ar-prog">第 0 / 0 页</span><span class="ar-round">第 1 轮</span></div>' +
          '<div class="ar-track"><div class="ar-fill"></div></div>' +
          '<div class="ar-elapsed-row"><span class="ar-k">已阅读时长</span><span class="ar-v ar-elapsed">00:00</span></div>' +
          '<div class="ar-note">循环阅读已开启，读完自动从头开始</div>' +
          '<div class="ar-ctrl">' +
            '<button class="ar-exit" type="button">终止</button>' +
          '</div>' +
        '</div>';
      (document.body || document.documentElement).appendChild(el);

      makeDraggable(el, el.querySelector('.ar-head'));
      el.querySelector('.ar-fold').addEventListener('click', (e) => {
        e.stopPropagation();
        el.classList.toggle('folded');
        e.currentTarget.textContent = el.classList.contains('folded') ? '+' : '−';
      });
      el.querySelector('.ar-exit').addEventListener('click', (e) => {
        e.stopPropagation();

        ui.stopped = true;
        ui.running = false;
        ui.frameCount = 0;
        cfg.running = false;
        AR.runtime.sendMessage({ type: 'EXIT' }).catch(() => {});
        setReading(false);
        stopKeepAlive();
        el.hidden = true;
        status('已终止自动阅读', 'warn');
      });
      ui.panel = el;
      refreshHiddenTip();
      return el;
    }

    function refreshHiddenTip() {
      if (!ui.panel) return;
      const warn = ui.panel.querySelector('.ar-warn');
      if (warn) warn.hidden = !document.hidden;
    }
    document.addEventListener('visibilitychange', refreshHiddenTip);

    function updatePanel() {
      if (!ui.panel || ui.panel.hidden) return;
      let label = '待机';
      if (ui.running && ui.frameCount > 0) {
        if (ui.finished) label = '已完成';
        else if (ui.activeNo === 0) label = '等待任务';
        else label = '阅读中';
      }
      const stateEl = ui.panel.querySelector('.ar-state');
      stateEl.textContent = label;
      stateEl.className = 'ar-state ' + (label === '阅读中' ? 'on' : label === '已完成' ? 'done' : '');
      ui.panel.querySelector('.ar-prog').textContent = `第 ${ui.index} / ${ui.total} 页`;
      ui.panel.querySelector('.ar-round').textContent =
        ui.frameCount > 1 ? `第 ${ui.round} 轮 · 第 ${ui.activeNo}/${ui.frameCount} 个` : `第 ${ui.round} 轮`;
      ui.panel.querySelector('.ar-elapsed').textContent = fmtClock(elapsedMs());
      ui.panel.querySelector('.ar-fill').style.width =
        ui.total ? (ui.index / ui.total * 100).toFixed(1) + '%' : '0%';
    }
    setInterval(updatePanel, 1000);

    function applyRunning(running) {
      if (running) {
        ui.stopped = false;
        ui.running = true;
        cfg.running = true;
      } else {
        ui.stopped = true;
        ui.running = false;
        ui.frameCount = 0;
        cfg.running = false;
        setReading(false);
        stopKeepAlive();
        if (ui.panel) ui.panel.hidden = true;
      }
    }

    AR.storage.onChanged.addListener((changes, area) => {
      if (area === 'sync' && changes.running && typeof changes.running.newValue === 'boolean') {
        applyRunning(changes.running.newValue);
      }
    });

    AR.runtime.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === 'STATE') {
        const serverRunning = msg.running !== false;
        if (!serverRunning) ui.stopped = false;
        if (ui.stopped && serverRunning) return;
        ui.index = msg.index; ui.total = msg.total; ui.round = msg.round;
        ui.frameCount = msg.frameCount; ui.activeNo = msg.activeFrameNo;
        ui.loop = !!msg.loop;
        ui.finished = !!msg.finished; ui.running = serverRunning;

        const reading = serverRunning && ui.frameCount > 0 && ui.activeNo > 0 && !ui.finished;
        if (serverRunning && ui.frameCount > 0) {
          ensurePanel();
          setReading(reading);
          if (reading) startKeepAlive(); else stopKeepAlive();
        } else {
          setReading(false);
          stopKeepAlive();
          if (ui.panel) ui.panel.hidden = true;
        }
        updatePanel();
        return;
      }
      if (msg.type === 'TOGGLE') applyRunning(msg.running !== false);
    });

    refreshCfg().then(() => {
      ui.loop = !!cfg.loop;

      AR.runtime.sendMessage({ type: 'GET_STATE' }).catch(() => {});
    });
    return;
  }

  const worker = {
    detected: false, pages: [], index: 0, idle: 0,
    timer: null, detectWait: null, active: false, lastNode: null
  };

  function clearDetectWait() {
    if (worker.detectWait) { clearInterval(worker.detectWait); worker.detectWait = null; }
  }

  window.addEventListener('pagehide', () => {
    if (worker.detected) {
      try { AR.runtime.sendMessage({ type: 'FRAME_GONE' }).catch(() => {}); } catch (_) {}
    }
  });

  function hasReaderHint() {
    return READER_HINTS.some((sel) => {
      try { return !!document.querySelector(sel); } catch (_) { return false; }
    });
  }
  function readable(node) {
    if (!node) return false;
    if (node.tagName === 'CANVAS') return node.width > 0 && node.height > 0;
    if (node.tagName === 'IMG') return true;

    if (node.querySelector('canvas, img')) return true;
    try { if (node.querySelector(TEXT_LAYER_SELECTOR)) return true; } catch (_) {}

    if (node.hasAttribute && (node.hasAttribute('data-page-number') || node.hasAttribute('data-page'))) return true;
    return false;
  }
  function collectPages() {
    const found = [];
    const seen = new Set();
    let root = document;

    for (const sel of READER_HINTS) {
      if (sel === TEXT_LAYER_SELECTOR) continue;
      try { const r = document.querySelector(sel); if (r) { root = r; break; } } catch (_) {}
    }

    for (const sel of PDF_PAGE_SELECTORS) {
      let nodes;
      try { nodes = [...root.querySelectorAll(sel)]; } catch (_) { continue; }
      for (const el of nodes) {
        if (seen.has(el) || !readable(el)) continue;
        seen.add(el); found.push(el);
      }
      if (found.length) break;
    }
    if (found.length) return found;

    let canvases;
    try { canvases = [...root.querySelectorAll('canvas')]; } catch (_) { canvases = []; }
    canvases = canvases.filter(c => c.width > 0 && c.height > 0);
    if (canvases.length >= 2) {
      canvases.forEach(c => { seen.add(c); found.push(c); });
      return found;
    }

    for (const sel of IMAGE_PAGE_SELECTORS) {
      let nodes;
      try { nodes = [...document.querySelectorAll(sel)]; } catch (_) { continue; }
      for (const el of nodes) {
        if (seen.has(el) || !readable(el)) continue;
        seen.add(el); found.push(el);
      }
      if (found.length) break;
    }
    return found;
  }

  function detectAndRegister() {
    if (!cfg.running) return false;
    if (worker.detected) return true;
    const pages = collectPages();
    if (!pages.length) return false;
    if (!hasReaderHint() && pages.length < 2) return false;
    worker.detected = true;
    worker.pages = pages;
    worker.index = 0;
    worker.idle = 0;
    AR.runtime.sendMessage({
      type: 'FRAME_READY', pages: pages.length, running: cfg.running !== false, loop: !!cfg.loop
    }).catch(() => {});
    status(`检测到 PDF 任务点：${pages.length} 页，已加入阅读队列`, 'ok');
    return true;
  }

  function currentPageIndex() {
    const pages = collectPages();
    if (pages.length) worker.pages = pages;
    for (let i = 0; i < worker.pages.length; i++) {
      let r;
      try { r = worker.pages[i].getBoundingClientRect(); } catch (_) { continue; }
      if (r.height <= 0 || r.bottom <= 1) continue;
      return r.top < -8 ? i + 1 : i;
    }
    return 0;
  }

  function startTicker() {
    clearTimeout(worker.timer);
    if (!worker.active) return;
    const schedule = () => {
      if (!worker.active) return;
      tick().then(() => {
        if (worker.active) worker.timer = setTimeout(schedule, perPage());
      });
    };
    worker.timer = setTimeout(schedule, perPage());
  }
  function stopTicker() {
    clearTimeout(worker.timer);
    worker.timer = null;
  }

  async function tick() {
    if (!worker.active) return;

    let lease = false;
    try { lease = await AR.runtime.sendMessage({ type: 'CHECK_ACTIVE' }); } catch (_) { lease = false; }
    if (!lease || !worker.active) { worker.active = false; stopTicker(); return; }

    if (worker.lastNode && !worker.lastNode.isConnected) {
      worker.active = false;
      stopTicker();
      AR.runtime.sendMessage({ type: 'FRAME_GONE' }).catch(() => {});
      return;
    }
    const pages = collectPages();
    if (pages.length) worker.pages = pages;
    const total = worker.pages.length;
    if (!total) return;
    if (worker.index >= total) {
      worker.idle += 1;
      if (worker.idle >= 3) {
        worker.active = false;
        stopTicker();
        AR.runtime.sendMessage({ type: 'FRAME_DONE' }).catch(() => {});
        status(`当前 PDF ${total} 页阅读完成`, 'ok');
      } else {

        gentleWheel(worker.lastNode, 120);
      }
      return;
    }
    worker.idle = 0;
    const node = worker.pages[worker.index];
    worker.lastNode = node;
    humanTurn(node);
    worker.index += 1;
    AR.runtime.sendMessage({ type: 'PROGRESS', index: worker.index, total }).catch(() => {});
  }

  function findNextButton() {
    for (const sel of NEXT_SELECTORS) {
      let nodes;
      try { nodes = [...document.querySelectorAll(sel)]; } catch (_) { continue; }
      for (const el of nodes) {
        if (el.offsetParent === null) continue;
        if (el.getAttribute('aria-disabled') === 'true') continue;
        if (/(disabled|prev|上一页)/i.test(el.className || '')) continue;
        return el;
      }
    }

    try {
      const candidates = [...document.querySelectorAll('a, button, span, div')]
        .filter(el => el.offsetParent !== null && /下一页|下页|next\s*page/i.test(el.textContent || ''));
      return candidates[candidates.length - 1] || null;
    } catch (_) { return null; }
  }

  function clickNext(node) {
    const btn = findNextButton();
    if (!btn) return false;
    try { btn.click(); } catch (_) { return false; }
    log('翻页方式：点击「下一页」按钮');
    return true;
  }

  function wheelOn(node, deltaY, count = 5) {
    try {
      window.postMessage({
        __ar: 'AR_TURN', action: 'wheel',
        selector: node && node.id ? '#' + node.id : '',
        deltaY, count, interval: 24
      }, '*');
    } catch (_) {}
  }
  function gentleWheel(node, deltaY) { wheelOn(node, deltaY, 2); }

  function smoothReveal(node) {
    try {
      if (typeof node.scrollIntoView === 'function') {
        node.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } catch (_) {
      try { node.scrollIntoView({ block: 'start' }); } catch (__) {}
    }
  }

  function humanTurn(node) {
    const mode = turnMode();
    if (mode === 'click') {
      if (clickNext(node)) { smoothReveal(node); return; }
      log('未找到「下一页」按钮，回退滚轮翻页');
      wheelTurn(node);
      return;
    }
    if (mode === 'auto') {
      if (clickNext(node)) { smoothReveal(node); return; }
      wheelTurn(node);
      return;
    }
    wheelTurn(node);
  }
  function wheelTurn(node) {
    log('翻页方式：滚轮 + 平滑滚动');

    wheelOn(node, 120, 6);

    smoothReveal(node);
  }

  AR.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return;

    if (msg.type === 'PING') {
      try { sendResponse({ ok: true }); } catch (_) {}
      return;
    }
    if (msg.type === 'ACTIVATE') {
      worker.active = true;
      worker.idle = 0;
      worker.lastNode = null;
      worker.index = msg.restart ? 0 : currentPageIndex();
      startTicker();
      return;
    }
    if (msg.type === 'DEACTIVATE') {
      worker.active = false;
      stopTicker();
      return;
    }
    if (msg.type === 'TOGGLE') applyWorkerRunning(msg.running !== false);
    if (msg.type === 'CONFIG') {
      refreshCfg().then(() => { if (worker.active) startTicker(); });
    }
  });

  function applyWorkerRunning(running) {
    if (running) {
      refreshCfg().then(() => {
        clearDetectWait();
        worker.detected = false;
        worker.index = 0; worker.idle = 0;
        detectAndRegister();
      });
    } else {
      cfg.running = false;
      worker.active = false;
      worker.detected = false;
      clearDetectWait();
      stopTicker();
    }
  }
  AR.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.running && typeof changes.running.newValue === 'boolean') {
      applyWorkerRunning(changes.running.newValue);
    }
  });

  refreshCfg().then(() => {
    if (!cfg.running) return;
    clearDetectWait();
    let tries = 0;
    worker.detectWait = setInterval(() => {
      tries += 1;
      if (!cfg.running) { clearDetectWait(); return; }
      if (detectAndRegister()) { clearDetectWait(); return; }
      if (tries > 40) clearDetectWait();
    }, 1500);
  });
})();
