/*
 * CuongbokIT Shared Gift Viewer UX Runtime v1.0.0
 *
 * Provides unified Fullscreen UX (mobile + PC), resilient ?id= gift fetching
 * with timeout/retry, and visualViewport height sync across all gift viewers.
 */
(function (global) {
  'use strict';

  var VERSION = '1.0.0';

  function activeFullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement || null;
  }

  function supportsFullscreen(target) {
    if (!target) return false;
    return !!(target.requestFullscreen || target.webkitRequestFullscreen || target.msRequestFullscreen);
  }

  function enterFullscreen(target) {
    var fn = target && (target.requestFullscreen || target.webkitRequestFullscreen || target.msRequestFullscreen);
    if (!fn) return Promise.resolve(false);
    try {
      var res = fn.call(target);
      if (res && typeof res.then === 'function') {
        return res.then(function () { return true; }).catch(function () { return false; });
      }
      return Promise.resolve(true);
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function exitFullscreen() {
    var fn = document.exitFullscreen || document.webkitExitFullscreen || document.msExitFullscreen;
    if (!fn) return Promise.resolve(false);
    try {
      var res = fn.call(document);
      if (res && typeof res.then === 'function') {
        return res.then(function () { return true; }).catch(function () { return false; });
      }
      return Promise.resolve(true);
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function ensureStyles() {
    if (document.getElementById('cuongbokit-viewer-ux-style')) return;
    var style = document.createElement('style');
    style.id = 'cuongbokit-viewer-ux-style';
    style.textContent = [
      '.cb-fs-btn{position:fixed;top:calc(14px + env(safe-area-inset-top,0px));right:calc(14px + env(safe-area-inset-right,0px));',
      'width:42px;height:42px;border-radius:50%;border:1.5px solid rgba(255,255,255,.38);',
      'background:rgba(12,18,34,.66);color:#fff;display:inline-flex;align-items:center;justify-content:center;',
      'cursor:pointer;z-index:1000010;backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);',
      'box-shadow:0 6px 20px rgba(0,0,0,.38);transition:transform .16s ease,background .2s ease,border-color .2s ease;',
      '-webkit-tap-highlight-color:transparent;padding:0;line-height:1;}',
      '.cb-fs-btn:hover{background:rgba(28,38,68,.84);border-color:rgba(255,255,255,.7);}',
      '.cb-fs-btn:active{transform:scale(.92);}',
      '.cb-fs-btn svg{width:19px;height:19px;stroke:currentColor;fill:none;stroke-width:2.1;stroke-linecap:round;stroke-linejoin:round;pointer-events:none;}',
      '.cb-fs-btn .cb-fs-exit{display:none;}',
      '.cb-fs-btn.is-fs .cb-fs-enter{display:none;}',
      '.cb-fs-btn.is-fs .cb-fs-exit{display:block;}',
      '.cb-fs-toast{position:fixed;top:calc(64px + env(safe-area-inset-top,0px));left:50%;transform:translateX(-50%);',
      'z-index:1000011;padding:7px 14px;border-radius:999px;background:rgba(12,18,34,.88);color:#fff;',
      'border:1px solid rgba(255,255,255,.28);font:600 12px/1.35 system-ui,-apple-system,sans-serif;',
      'pointer-events:none;opacity:0;transition:opacity .25s ease;max-width:calc(100vw - 28px);text-align:center;}',
      '.cb-fs-toast.show{opacity:1;}'
    ].join('');
    document.head.appendChild(style);
  }

  function showToast(msg) {
    ensureStyles();
    var el = document.getElementById('cb-fs-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'cb-fs-toast';
      el.className = 'cb-fs-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  function mountFullscreenButton(options) {
    ensureStyles();
    var opts = options || {};
    var target = opts.target || document.documentElement;
    var parent = opts.parent || document.body;
    var btn = opts.button || document.createElement('button');
    if (!opts.button) {
      btn.type = 'button';
      btn.className = 'cb-fs-btn' + (opts.extraClass ? (' ' + opts.extraClass) : '');
      if (opts.style) btn.style.cssText = opts.style;
      btn.innerHTML =
        '<svg class="cb-fs-enter" viewBox="0 0 24 24" aria-hidden="true">' +
          '<path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/>' +
        '</svg>' +
        '<svg class="cb-fs-exit" viewBox="0 0 24 24" aria-hidden="true">' +
          '<path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/>' +
        '</svg>';
      parent.appendChild(btn);
    }

    function sync() {
      var isFs = !!activeFullscreenElement();
      btn.classList.toggle('is-fs', isFs);
      btn.title = isFs ? 'Thoát toàn màn hình' : 'Toàn màn hình';
      btn.setAttribute('aria-label', btn.title);
      btn.setAttribute('aria-pressed', String(isFs));
      if (typeof opts.onChange === 'function') opts.onChange(isFs);
    }

    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (activeFullscreenElement()) {
        exitFullscreen().then(sync);
      } else if (supportsFullscreen(target)) {
        enterFullscreen(target).then(function (ok) {
          if (!ok) {
            window.scrollTo(0, 1);
            showToast('Trình duyệt này đang giới hạn chế độ toàn màn hình.');
          }
          sync();
        });
      } else {
        window.scrollTo(0, 1);
        showToast('Xoay ngang hoặc ẩn thanh địa chỉ để xem toàn màn hình đẹp hơn!');
      }
    });

    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('webkitfullscreenchange', sync);
    sync();
    return btn;
  }

  function fetchGiftJson(url, options) {
    var opts = options || {};
    var retries = Number.isFinite(opts.retries) ? opts.retries : 2;
    var timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 12000;
    var attempt = 0;

    function run() {
      attempt += 1;
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var tid = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeoutMs);
      return fetch(url, ctrl ? { signal: ctrl.signal } : {})
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        })
        .finally(function () { clearTimeout(tid); })
        .catch(function (err) {
          if (attempt <= retries) {
            return new Promise(function (resolve) { setTimeout(resolve, 900 * attempt); }).then(run);
          }
          throw err;
        });
    }
    return run();
  }

  function bindViewportHeight(cssVarName, onUpdate) {
    var prop = cssVarName || '--app-h';
    function update() {
      var vv = global.visualViewport;
      var h = Math.round((vv && vv.height) || global.innerHeight || document.documentElement.clientHeight);
      if (h > 100) document.documentElement.style.setProperty(prop, h + 'px');
      if (typeof onUpdate === 'function') onUpdate(h);
    }
    global.addEventListener('resize', update);
    global.addEventListener('orientationchange', function () {
      update();
      setTimeout(update, 140);
    });
    if (global.visualViewport) global.visualViewport.addEventListener('resize', update);
    update();
    return update;
  }

  global.GiftViewerUX = Object.freeze({
    version: VERSION,
    mountFullscreenButton: mountFullscreenButton,
    fetchGiftJson: fetchGiftJson,
    bindViewportHeight: bindViewportHeight
  });
})(window);
