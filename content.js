/*
 * content.js — PDF 自动阅读（隔离世界，运行于所有帧）
 *
 * 架构（集中调度，解决「一个章节多个 PDF 同时运行」）：
 *   顶层帧 frameId=0  = 唯一 UI 宿主 + 全局计时器；不检测、不翻页。
 *   PDF iframe 帧      = 执行器；检测 PDF、逐页仿真翻页、上报进度与完成。
 *   background        = 按 frameId 维护 PDF 队列，同一时刻只 ACTIVATE 一个帧，
 *                       收到 FRAME_DONE 后自动切换到下一个。
 *
 * 计时：顶层帧 startTs 只在「启动/终止」时变更；循环重头、切换 PDF 都不清零。
 *
 * 仿真翻页（v2.4.0）：
 *   - wheel 模式：主世界脚本(page.js)派发真实 wheel 事件 + scrollIntoView(smooth)，
 *                 模拟人手滚轮滚动，触发阅读器自身的 scroll/可见页计算。
 *   - click 模式：点击阅读器的「下一页」按钮，模拟人手点击。
 *   - auto  模式：优先 click，找不到按钮时回退 wheel。
 *   停留时间 = 基准 interval(2000ms) + 函数生成的随机偏移(1000~3000ms)，每次翻页重新抽取。
 *   页面检测同时支持：图片序列型 PDF（预渲染 PNG）与文本型 PDF（PDF.js canvas/textLayer）。
 *
 * 防息屏（v2.6.4）：阅读期间申请 Screen Wake Lock 阻止显示器息屏——息屏会让
 *   document.hidden=true，学习通埋点脚本 addPoint.js 的 `if(document.hidden) return;`
 *   随即停发 s=2，该时段不计入阅读时长。仅在阅读运行时开启，终止时释放；
 *   不被支持或被拒时静默降级，不影响主流程。（v2.6.4 已移除音频保活：后台标签页
 *   本就 document.hidden=true 不计时，音频保活对时长无意义。）
 */
(() => {
  'use strict';
  if (window.__arLoaded) return;
  window.__arLoaded = true;

  // 跨浏览器 API 兼容层：Chromium 系用 AR.*；Firefox 用 browser.*（原生 Promise）
  const AR = (typeof browser !== 'undefined' && browser && browser.runtime &&
    typeof browser.runtime.getURL === 'function') ? browser : chrome;

 
  const DEFAULTS = { running: true, interval: 2000, turnMode: 'auto', loop: true };
  let cfg = { ...DEFAULTS };

  // 文本型 PDF（PDF.js 渲染）页容器：canvas + textLayer 结构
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
  // 图片序列型 PDF（学习通常把 PDF 预渲染为 PNG 序列）
  const IMAGE_PAGE_SELECTORS = [
    'li[id^="anchor"]',
    '.fileBox > ul > li',
    '#imgBox > ul > li',
    '#pdfContent li',
    'img[src*="clksdk.com"]'
  ];
  // 阅读器容器特征：命中任一即认为是文档阅读器而非目录大纲
  const READER_HINTS = [
    '#pdfContainer', '.pdfBox', '.pdfViewer', '#pdfContent',
    '#pdfViewport', '#imgBox', '.fileBox', '#docContainer',
    '.textLayer', '#viewer', '.pdfViewer'
  ];
  // 文本型 PDF 的页内文本层（用于 readable 判定，不作为独立页）
  const TEXT_LAYER_SELECTOR = '.textLayer';
  // 「下一页」按钮候选（click / auto 模式使用）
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
    // v2.6.5 迁移：旧版默认基准 1500ms 升为 2000ms；用户若没手动改过（仍是旧默认）就更新
    if (Number(cfg.interval) === 1500) {
      cfg.interval = DEFAULTS.interval;
      AR.storage.sync.set({ interval: DEFAULTS.interval }).catch(() => {});
    }
  }
  function isTop() { return window === window.top; }

  // 随机偏移量：由函数生成 [1000, 3000] 毫秒的整数，每页调用一次
  function randomOffset() {
    return 1000 + Math.floor(Math.random() * 2001); // 1000..3000
  }
  // 每页停留时间 = 基准值 + 函数生成的随机偏移，clamp 到 >= 200ms
  function perPage() {
    const base = Math.max(200, Number(cfg.interval) || DEFAULTS.interval);
    const offset = randomOffset();
    const ms = Math.max(200, base + offset);
    log(`本页停留 ${ms}ms（基准 ${base} + 随机偏移 ${offset}）`);
    return ms;
  }
  // 翻页方式固定为 auto（优先点击下一页，回退滚轮），不在面板暴露
  function turnMode() { return 'auto'; }
  function fmtClock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }

  // 所有帧都在主世界注入探针：既观察上报请求，也承载仿真滚轮事件的派发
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

  // ============================================================
  // 顶层帧：唯一面板 + 全局计时（不检测、不翻页）
  // ============================================================
  if (isTop()) {
    const ui = {
      index: 0, total: 0, round: 1,
      frameCount: 0, activeNo: 0,
      loop: true, finished: false, running: true,
      stopped: false, // 本地终止锁：点终止后忽略迟到的“运行中” STATE，防止面板被弹回
      startTs: null, panel: null
    };
    function elapsedMs() { return ui.startTs != null ? Date.now() - ui.startTs : 0; }
    function beginTiming() { if (ui.startTs == null) ui.startTs = Date.now(); }
    function endTiming() { ui.startTs = null; }

    // ---- 屏幕常亮锁（Screen Wake Lock）----
    // 只有页面可见（前台标签）时学习通埋点才会计时：息屏/切标签都会让 document.hidden=true，
    // addPoint.js 的 `if(document.hidden) return;` 随即停发 s=2。Wake Lock 由浏览器向系统
    // 申请屏幕常亮，阻止息屏；切后台时浏览器会自动释放，回到前台由 visibilitychange 重申请。
    // CPU 开销近乎为零，不支持或被拒时静默降级，不影响翻页。
    const keepAlive = { active: false };
    let wakeLockSentinel = null;
    let wakeLockWanted = false;
    async function acquireScreenLock() {
      wakeLockWanted = true;
      if (wakeLockSentinel || !('wakeLock' in navigator)) return;
      try {
        const sentinel = await navigator.wakeLock.request('screen');
        // 申请期间可能已被停止，若已不需要则立即释放
        if (!wakeLockWanted) { try { sentinel.release(); } catch (_) {} return; }
        wakeLockSentinel = sentinel;
        sentinel.addEventListener('release', () => {
          // 系统可能因切后台/低电量释放；仍需要且可见时自动重申请
          if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
          if (wakeLockWanted && !document.hidden) acquireScreenLock();
        });
      } catch (_) { /* 不支持或被拒：静默降级，不影响翻页 */ }
    }
    function releaseScreenLock() {
      wakeLockWanted = false;
      const s = wakeLockSentinel;
      wakeLockSentinel = null;
      if (s) { try { s.release().catch(() => {}); } catch (_) {} }
    }
    function startKeepAlive() {
      if (keepAlive.active) return; // 幂等：STATE 消息频繁到达，避免重复申请
      keepAlive.active = true;
      acquireScreenLock();
    }
    function stopKeepAlive() {
      if (!keepAlive.active) return;
      keepAlive.active = false;
      releaseScreenLock();
    }

    // 切回前台时若仍在阅读，重新申请常亮锁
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
        // 本地先进入已终止状态（不依赖后台消息一定送达），避免被迟到的 STATE 弹回
        ui.stopped = true;
        ui.running = false;
        ui.frameCount = 0;
        cfg.running = false;
        AR.runtime.sendMessage({ type: 'EXIT' }).catch(() => {});
        endTiming();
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

    // 统一的运行态切换：message 与 storage.onChanged 共用，确保终止消息不送达时也能停
    function applyRunning(running) {
      if (running) {
        ui.stopped = false;
        ui.running = true;
        cfg.running = true;
        beginTiming();
        startKeepAlive();
      } else {
        ui.stopped = true;
        ui.running = false;
        ui.frameCount = 0;
        cfg.running = false;
        endTiming();
        stopKeepAlive();
        if (ui.panel) ui.panel.hidden = true;
      }
    }
    // 兜底：直接监听 storage.running，绕过 tabs.sendMessage 只到顶层帧的限制
    AR.storage.onChanged.addListener((changes, area) => {
      if (area === 'sync' && changes.running && typeof changes.running.newValue === 'boolean') {
        applyRunning(changes.running.newValue);
      }
    });

    AR.runtime.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === 'STATE') {
        const serverRunning = msg.running !== false;
        if (!serverRunning) ui.stopped = false; // 后台已确认停止，解除本地终止锁
        if (ui.stopped && serverRunning) return; // 本地已终止：忽略迟到的“运行中”状态，防止面板弹回
        ui.index = msg.index; ui.total = msg.total; ui.round = msg.round;
        ui.frameCount = msg.frameCount; ui.activeNo = msg.activeFrameNo;
        ui.loop = !!msg.loop;
        ui.finished = !!msg.finished; ui.running = serverRunning;
        if (ui.running && ui.frameCount > 0) { ensurePanel(); startKeepAlive(); }
        else { if (ui.panel) ui.panel.hidden = true; stopKeepAlive(); }
        updatePanel();
        return;
      }
      if (msg.type === 'TOGGLE') applyRunning(msg.running !== false);
    });

    refreshCfg().then(() => {
      ui.loop = !!cfg.loop;
      if (cfg.running) { beginTiming(); startKeepAlive(); }
      AR.runtime.sendMessage({ type: 'GET_STATE' }).catch(() => {});
    });
    return; // 顶层帧到此为止
  }

  // ============================================================
  // PDF iframe 帧：执行器（检测 + 仿真翻页 + 上报），无 UI、无计时
  // ============================================================
  const worker = {
    detected: false, pages: [], index: 0, idle: 0,
    timer: null, detectWait: null, active: false, lastNode: null
  };

  function clearDetectWait() {
    if (worker.detectWait) { clearInterval(worker.detectWait); worker.detectWait = null; }
  }

  // 帧被卸载（PDF 关闭 / 页面切换 / iframe 销毁）时尽力通知后台。
  // 发送可能不保证送达，后台另有看门狗兜底。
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
    // 文本型 PDF：页容器内是渲染 canvas 和/或文字选择层 textLayer
    if (node.querySelector('canvas, img')) return true;
    try { if (node.querySelector(TEXT_LAYER_SELECTOR)) return true; } catch (_) {}
    // PDF.js 的 .page 带 data-page-number，即使文字层尚未渲染也算一页
    if (node.hasAttribute && (node.hasAttribute('data-page-number') || node.hasAttribute('data-page'))) return true;
    return false;
  }
  function collectPages() {
    const found = [];
    const seen = new Set();
    let root = document;
    // 只选真正的文档容器作为搜索根；.textLayer 仅用于特征识别，不能当 root
    for (const sel of READER_HINTS) {
      if (sel === TEXT_LAYER_SELECTOR) continue;
      try { const r = document.querySelector(sel); if (r) { root = r; break; } } catch (_) {}
    }

    // 1) PDF 页容器（.page / data-page / canvas 容器）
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

    // 2) 多个独立 canvas（PDF.js 常见：每页一个 canvas）
    let canvases;
    try { canvases = [...root.querySelectorAll('canvas')]; } catch (_) { canvases = []; }
    canvases = canvases.filter(c => c.width > 0 && c.height > 0);
    if (canvases.length >= 2) {
      canvases.forEach(c => { seen.add(c); found.push(c); });
      return found;
    }

    // 3) 图片序列型 PDF（兼容旧 PPT(PNG) 结构）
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
    if (!cfg.running) return false; // 已终止：不再注册/上报 FRAME_READY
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

  // 用 setTimeout 递归，才能做到「每页」重新抽取停留时长
  function startTicker() {
    clearTimeout(worker.timer);
    if (!worker.active) return;
    const schedule = () => {
      if (!worker.active) return;
      tick();
      if (worker.active) worker.timer = setTimeout(schedule, perPage());
    };
    worker.timer = setTimeout(schedule, perPage());
  }
  function stopTicker() {
    clearTimeout(worker.timer);
    worker.timer = null;
  }

  function tick() {
    if (!worker.active) return;
    // 该 PDF 的节点已从文档中移除（用户手动关闭了这个 PDF）→ 立即通知后台让位，
    // 否则后台会一直等待这个已消失的帧，导致「再打开新 PDF 识别不到页数」。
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
        worker.active = false; // 阻止 setTimeout 继续排程
        stopTicker();
        AR.runtime.sendMessage({ type: 'FRAME_DONE' }).catch(() => {});
        status(`当前 PDF ${total} 页阅读完成`, 'ok');
      } else {
        // 空闲期再滚动一下末页，模拟人停留翻阅，等待懒加载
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

  // ---------- 仿真翻页 ----------
  function findNextButton() {
    for (const sel of NEXT_SELECTORS) {
      let nodes;
      try { nodes = [...document.querySelectorAll(sel)]; } catch (_) { continue; }
      for (const el of nodes) {
        if (el.offsetParent === null) continue; // 不可见
        if (el.getAttribute('aria-disabled') === 'true') continue;
        if (/(disabled|prev|上一页)/i.test(el.className || '')) continue;
        return el;
      }
    }
    // 退而求其次：按文本匹配「下一页」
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

  // 通过主世界脚本派发真实 wheel 事件（可被阅读器自身的 wheel 监听器捕获）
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
    // 先派发若干次小步 wheel，模拟人手滚动一页
    wheelOn(node, 120, 6);
    // 再用平滑滚动精确定位到目标页（触发阅读器 scroll / 可见页计算）
    smoothReveal(node);
  }

  AR.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return;
    // 后台探活：显式应答，证明该帧仍存活（未被用户关闭）
    if (msg.type === 'PING') {
      try { sendResponse({ ok: true }); } catch (_) {}
      return;
    }
    if (msg.type === 'ACTIVATE') {
      worker.active = true;
      worker.index = 0;
      worker.idle = 0;
      worker.lastNode = null;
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

  // worker 统一的运行态切换：tabs.sendMessage 默认只到顶层帧，iframe 里的 worker
  // 必须靠 storage.onChanged 兜底才能可靠收到终止，否则出现“终止后仍翻页、切章节才停”。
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
      if (tries > 40) clearDetectWait(); // 静默退出：顶层帧与非 PDF 帧不误报
    }, 1500);
  });
})();
