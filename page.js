/*
 * page.js — 注入到主世界（MAIN world），所有帧均注入
 *
 * 两项职责：
 *   1) 只读观察页面自身的 fetch / XMLHttpRequest，把「上报类」请求转发给内容脚本，
 *      便于确认学习通用哪个接口/参数判定阅读完成。不修改、不重放任何请求。
 *   2) 接收内容脚本(隔离世界)的 AR_TURN 指令，在主世界派发真实的 wheel 事件。
 *      只有主世界派发的事件才能被页面阅读器自身绑定的 wheel 监听器捕获。
 */
(() => {
  'use strict';
  if (window.__arPageLoaded) return;
  window.__arPageLoaded = true;

  const KEYWORDS = /log|heartbeat|study|progress|record|report|dtoken|keepalive|duration|readtime|task|schedule/i;
  const MAX = 500;

  function emit(kind, url, method, body) {
    if (!KEYWORDS.test(url || '')) return;
    try {
      window.postMessage({ __ar: 'AR_REPORT', kind, url, method, body: String(body || '').slice(0, MAX) }, '*');
    } catch (_) {}
  }

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : ((input && input.url) || '');
      emit('fetch', url, (init && init.method) || (input && input.method) || 'GET', init && init.body);
      return origFetch.apply(this, arguments);
    };
  }

  const X = window.XMLHttpRequest;
  if (X) {
    const oo = X.prototype.open, os = X.prototype.send;
    X.prototype.open = function (m, u) { this.__arU = u; this.__arM = m; return oo.apply(this, arguments); };
    X.prototype.send = function (b) { emit('xhr', this.__arU || '', this.__arM || 'GET', b); return os.apply(this, arguments); };
  }

  // ---- 仿真滚轮：在主世界派发 wheel 事件，供阅读器自身监听器捕获 ----
  function dispatchWheel(target, deltaY) {
    try {
      const ev = new WheelEvent('wheel', {
        deltaY: deltaY,
        deltaX: 0,
        deltaMode: 0,
        bubbles: true,
        cancelable: true,
        clientX: Math.floor((window.innerWidth || 800) / 2),
        clientY: Math.floor((window.innerHeight || 600) / 2)
      });
      (target || window).dispatchEvent(ev);
    } catch (_) {
      // 极老浏览器无 WheelEvent 构造器时，用 createEvent 兜底
      try {
        const ev = document.createEvent('MouseEvents');
        ev.initEvent('wheel', true, true);
        ev.deltaY = deltaY;
        (target || window).dispatchEvent(ev);
      } catch (__) {}
    }
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.__ar !== 'AR_TURN') return;
    if (d.action !== 'wheel') return;
    let target = window;
    if (d.selector) {
      try { target = document.querySelector(d.selector) || window; } catch (_) { target = window; }
    }
    const count = Math.max(1, Number(d.count) || 5);
    const deltaY = Number(d.deltaY) || 100;
    const gap = Math.max(8, Number(d.interval) || 24);
    let i = 0;
    const id = setInterval(() => {
      dispatchWheel(target, deltaY);
      if (++i >= count) clearInterval(id);
    }, gap);
  });

  console.log('[AutoReader] 主世界探针已就绪（含仿真滚轮）');
})();
