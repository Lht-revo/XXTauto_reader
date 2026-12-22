// page.js — 主世界脚本：观察上报请求、派发仿真滚轮事件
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
