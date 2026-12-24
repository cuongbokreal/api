/*
 * CuongbokIT Gift Payment Runtime v1.1.6
 *
 * Browser-only. Payment validity is still decided only by the configured
 * Apps Script endpoint. With manualStart enabled, no transaction request is
 * made until the customer explicitly confirms they have transferred money.
 *
 * v1.1.6 improvements:
 * - Built-in runtime.rescue(donateId): Smart Paid-ID Rescue across all gifts
 *   so paid customers whose tab was killed can finish creating their link from
 *   the Donate ID lookup box without paying twice.
 * - Smooth animated 0% -> 100% progress bar + exact error surfacing inside modal.
 * - One-tap "Copy nội dung CK" & "Mở / Lưu mã QR" + instant return-from-app poll.
 * - localStorage mirror + prevents stale paid-modal loops when onPaid succeeds.
 */
(function (global) {
  'use strict';

  var VERSION = '1.1.6';
  var activeProgressApi = null;

  function copy(value) { return JSON.parse(JSON.stringify(value)); }

  function parseSaved(raw) {
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (error) { return null; }
  }

  function load(key) {
    try {
      var fromSession = parseSaved(global.sessionStorage.getItem(key));
      if (fromSession) return fromSession;
    } catch (ignored) {}
    try {
      var fromLocal = parseSaved(global.localStorage.getItem(key + '.ls'));
      if (fromLocal && fromLocal.expiresAt && Date.now() < fromLocal.expiresAt && fromLocal.status !== 'expired') {
        try { global.sessionStorage.setItem(key, JSON.stringify(fromLocal)); } catch (ignoredSync) {}
        return fromLocal;
      }
      if (fromLocal) global.localStorage.removeItem(key + '.ls');
    } catch (ignoredLocal) {}
    return null;
  }

  function save(key, value) {
    var serialised = JSON.stringify(value);
    try { global.sessionStorage.setItem(key, serialised); }
    catch (error) { /* Storage is an enhancement, never a payment blocker. */ }
    try { global.localStorage.setItem(key + '.ls', serialised); }
    catch (ignoredLocal) {}
  }

  function remove(key) {
    try { global.sessionStorage.removeItem(key); }
    catch (error) { /* Ignore unavailable browser storage. */ }
    try { global.localStorage.removeItem(key + '.ls'); }
    catch (ignoredLocal) {}
  }

  function parseAmount(v) {
    if (typeof v === 'number' && isFinite(v)) return Math.floor(v);
    var digits = String(v || '').trim().replace(/[.,]\d{1,2}$/, '').replace(/[^0-9]/g, '');
    return digits ? Number(digits) : 0;
  }

  function copyText(text) {
    if (global.navigator && global.navigator.clipboard && global.navigator.clipboard.writeText) {
      return global.navigator.clipboard.writeText(text).catch(function () {
        return fallbackCopy(text);
      });
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      var ta = global.document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'readonly');
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
      global.document.body.appendChild(ta);
      ta.select();
      global.document.execCommand('copy');
      ta.remove();
      return true;
    } catch (e) {
      return false;
    }
  }

  function request(url, timeoutMs) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timeoutId = global.setTimeout(function () { if (controller) controller.abort(); }, timeoutMs);
    return global.fetch(url, controller ? { signal: controller.signal, cache: 'no-store' } : { cache: 'no-store' })
      .then(function (response) {
        if (!response.ok) throw new Error('Payment status request failed');
        return response.json();
      })
      .finally(function () { global.clearTimeout(timeoutId); });
  }

  function renderProgressOnPopup(root, percent, label) {
    if (!root) return false;
    var clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    var box = root.querySelector('#gift-payment-progress');
    if (!box) {
      var anchor = root.querySelector('#gift-payment-status') || root.querySelector('.swal2-html-container');
      if (!anchor) return false;
      box = global.document.createElement('div');
      box.id = 'gift-payment-progress';
      box.className = 'gift-payment-progress';
      box.setAttribute('role', 'progressbar');
      box.setAttribute('aria-valuemin', '0');
      box.setAttribute('aria-valuemax', '100');
      box.innerHTML =
        '<div class="gift-payment-progress-head">' +
          '<span class="gift-payment-progress-label" id="gift-payment-progress-label"></span>' +
          '<span class="gift-payment-progress-pct" id="gift-payment-progress-pct">0%</span>' +
        '</div>' +
        '<div class="gift-payment-progress-track">' +
          '<div class="gift-payment-progress-fill" id="gift-payment-progress-fill" style="width:0%"></div>' +
        '</div>';
      if (anchor.id === 'gift-payment-status') {
        anchor.insertAdjacentElement('afterend', box);
      } else {
        anchor.appendChild(box);
      }
    }
    box.classList.remove('hidden');
    box.setAttribute('aria-valuenow', String(clamped));
    var lblEl = box.querySelector('#gift-payment-progress-label');
    var pctEl = box.querySelector('#gift-payment-progress-pct');
    var fillEl = box.querySelector('#gift-payment-progress-fill');
    if (lblEl && label) lblEl.textContent = String(label);
    if (pctEl) pctEl.textContent = clamped + '%';
    if (fillEl) {
      fillEl.style.width = clamped + '%';
      fillEl.classList.toggle('is-done', clamped >= 100);
    }
    box.classList.toggle('is-done', clamped >= 100);
    return true;
  }

  function create(config) {
    if (!config || !config.storageKey || !config.swal || !config.createDonationId || !config.statusUrl || !config.transferContent || !config.qrUrl || !config.isPaid || !config.onPaid) {
      throw new Error('GiftPayment requires storageKey, swal, createDonationId, statusUrl, transferContent, qrUrl, isPaid and onPaid.');
    }

    var state = null;
    var pollTimer = null;
    var progressTimer = null;
    var currentProgress = 0;
    var progressCeiling = 88;
    var inFlight = false;
    var checkAttempts = 0;
    var processing = false;
    var closedForCompletion = false;
    var manualStart = config.manualStart === true;
    var pollIntervalMs = config.pollIntervalMs || 5000;
    var requestTimeoutMs = config.requestTimeoutMs || 12000;
    var expiresInMs = config.expiresInMs || 15 * 60 * 1000;
    var swal = config.swal;
    var resumeListenerBound = false;

    function persist() { if (state) save(config.storageKey, state); }
    function clearPoll() { if (pollTimer) global.clearTimeout(pollTimer); pollTimer = null; }
    function stopProgressTrickle() { if (progressTimer) global.clearInterval(progressTimer); progressTimer = null; }
    function isExpired() { return !state || Date.now() >= state.expiresAt; }
    function amount() {
      var value = Number(state.amount);
      return Math.max(Number(config.minAmount) || 0, Number.isFinite(value) ? value : 0);
    }
    function transferContent() { return config.transferContent(state); }
    function qrUrl() { return config.qrUrl(state, amount(), transferContent()); }
    function popup() { return swal.getPopup ? swal.getPopup() : null; }

    function setStatus(message, className) {
      var root = popup();
      var status = root && root.querySelector('#gift-payment-status');
      if (!status) return;
      status.className = className || 'gift-payment-status';
      status.textContent = message;
    }

    function setProgress(percent, label) {
      var target = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
      if (target > currentProgress || target === 0) currentProgress = target;
      if (target >= 100) {
        stopProgressTrickle();
        currentProgress = 100;
      } else if (target >= 80) {
        progressCeiling = 96;
      } else if (target >= 15) {
        progressCeiling = 88;
      }
      renderProgressOnPopup(popup(), currentProgress, label);
    }

    function clearProgress() {
      stopProgressTrickle();
      currentProgress = 0;
      progressCeiling = 88;
      var root = popup();
      var box = root && root.querySelector('#gift-payment-progress');
      if (box) box.remove();
    }

    function startProgressTrickle() {
      stopProgressTrickle();
      currentProgress = 0;
      progressCeiling = 88;
      setProgress(10, 'Đã xác nhận thanh toán! Đang khởi tạo quà…');
      progressTimer = global.setInterval(function () {
        if (!popup()) { stopProgressTrickle(); return; }
        if (currentProgress < progressCeiling) {
          var step = currentProgress < 35 ? 3 : (currentProgress < 70 ? 2 : 1);
          currentProgress = Math.min(progressCeiling, currentProgress + step);
          renderProgressOnPopup(popup(), currentProgress, null);
        }
      }, 450);
    }

    function setAction(kind) {
      var root = popup();
      var action = root && root.querySelector('#gift-payment-action');
      if (!action) return;
      if (kind === 'confirm') {
        action.innerHTML =
          '<div class="gift-payment-confirm-callout">' +
            '<span class="gift-payment-confirm-label">Bước cuối sau khi chuyển khoản</span>' +
            '<button class="gift-payment-confirm" id="gift-payment-confirm" type="button">' +
              '<span class="gift-payment-confirm-icon">✓</span>' +
              '<span>Tôi đã chuyển khoản — kiểm tra ngay<small>Tự động kiểm tra và tạo link quà ngay khi nhận tiền</small></span>' +
            '</button>' +
          '</div>';
        action.querySelector('#gift-payment-confirm').addEventListener('click', beginChecking);
      } else if (kind === 'retry') {
        action.innerHTML = '<button class="gift-payment-confirm" id="gift-payment-retry" type="button">Tạo lại link quà</button>';
        action.querySelector('#gift-payment-retry').addEventListener('click', processPaid);
      } else if (kind === 'checking') {
        action.innerHTML =
          '<button class="gift-payment-confirm" disabled="disabled" type="button">Đang kiểm tra giao dịch…</button>' +
          '<button class="gift-payment-recheck" id="gift-payment-recheck" type="button">Kiểm tra lại ngay</button>';
        var recheckBtn = action.querySelector('#gift-payment-recheck');
        if (recheckBtn) {
          recheckBtn.addEventListener('click', function () {
            if (!inFlight && state && state.status === 'checking') schedulePoll(0);
          });
        }
      } else {
        action.innerHTML = '';
      }
    }

    function setCancelVisible(visible) {
      var root = popup();
      var cancelBtn = root && root.querySelector('.swal2-cancel');
      if (cancelBtn) cancelBtn.style.display = visible ? '' : 'none';
    }

    function updateAmount(value) {
      if (!state || state.status !== 'pending') return;
      state.amount = Math.max(Number(config.minAmount) || 0, Number(value) || 0);
      persist();
      var root = popup();
      if (!root) return;
      var qr = root.querySelector('#gift-payment-qr');
      var summary = root.querySelector('#gift-payment-summary');
      var saveLink = root.querySelector('#gift-payment-save-qr');
      var nextQr = qrUrl();
      if (qr) qr.src = nextQr;
      if (saveLink) saveLink.href = nextQr;
      if (summary) summary.innerHTML = 'Nội dung: <b>' + transferContent() + '</b> | <b>' + amount().toLocaleString('vi-VN') + 'đ</b>';
    }

    function paymentHtml() {
      var copyTextMsg = manualStart
        ? 'Quét mã trong app ngân hàng (hoặc bấm Lưu mã QR / Copy nội dung). Khi chuyển xong, bấm nút xác nhận bên dưới.'
        : 'Quét mã trong app ngân hàng. Khi quay lại trang này, hệ thống sẽ tự kiểm tra giao dịch.';
      var currentQr = qrUrl();
      return '' +
        '<div class="gift-payment" data-gift-payment="v1.1.6">' +
          '<div class="gift-payment-paybox" id="gift-payment-paybox">' +
            '<p class="gift-payment-copy">' + copyTextMsg + '</p>' +
            '<label class="gift-payment-label" for="gift-payment-amount">Số tiền donate</label>' +
            '<input id="gift-payment-amount" min="' + (Number(config.minAmount) || 0) + '" type="number" value="' + amount() + '" ' + (state.status === 'pending' ? '' : 'disabled="disabled"') + ' />' +
            '<div class="gift-payment-qr-wrap"><img alt="Mã QR thanh toán" id="gift-payment-qr" src="' + currentQr + '" /></div>' +
            '<p class="gift-payment-summary" id="gift-payment-summary">Nội dung: <b>' + transferContent() + '</b> | <b>' + amount().toLocaleString('vi-VN') + 'đ</b></p>' +
            '<div class="gift-payment-tools">' +
              '<button class="gift-payment-tool-btn" id="gift-payment-copy-content" type="button">📋 Copy nội dung CK</button>' +
              '<a class="gift-payment-tool-btn" download="qr-thanh-toan-' + state.donateId + '.png" href="' + currentQr + '" id="gift-payment-save-qr" rel="noopener" target="_blank">📥 Mở / Lưu mã QR</a>' +
            '</div>' +
            '<p class="gift-payment-warning"><strong>Lưu ý:</strong> Không chỉnh sửa nội dung chuyển khoản. Hãy giữ đúng Donate ID và thanh toán ít nhất số tiền tối thiểu; giao dịch thiếu tiền sẽ không tạo được quà.</p>' +
          '</div>' +
          '<p class="gift-payment-status" id="gift-payment-status"></p>' +
          '<div class="gift-payment-action" id="gift-payment-action"></div>' +
          '<p class="gift-payment-help">Bạn có thể chuyển sang app ngân hàng rồi quay lại; phiên thanh toán &amp; ảnh gốc luôn được tự động khôi phục.</p>' +
        '</div>';
    }

    function setPayboxCompact(compact) {
      var root = popup();
      var box = root && root.querySelector('#gift-payment-paybox');
      if (box) box.classList.toggle('is-hidden', Boolean(compact));
    }

    function onAppReturn() {
      if (global.document && global.document.hidden) return;
      if (!state || processing || inFlight || !popup()) return;
      if (state.status === 'checking') {
        setStatus('Đã quay lại trang. Đang kiểm tra giao dịch ngay…');
        schedulePoll(150);
      }
    }

    function bindReturnListeners() {
      if (resumeListenerBound) return;
      resumeListenerBound = true;
      if (global.document) global.document.addEventListener('visibilitychange', onAppReturn);
      global.addEventListener('focus', onAppReturn);
    }

    function unbindReturnListeners() {
      if (!resumeListenerBound) return;
      resumeListenerBound = false;
      if (global.document) global.document.removeEventListener('visibilitychange', onAppReturn);
      global.removeEventListener('focus', onAppReturn);
    }

    function open(resumed, autoProcessPaid) {
      closedForCompletion = false;
      checkAttempts = 0;
      activeProgressApi = { setProgress: setProgress, clearProgress: clearProgress };
      swal.fire({
        title: (config.title || 'Thanh toán') + ' <small>#' + state.donateId + '</small>',
        html: paymentHtml(),
        showCancelButton: true,
        showConfirmButton: false,
        cancelButtonText: config.cancelText || 'Đóng tạm',
        allowOutsideClick: function () { return !processing; },
        allowEscapeKey: function () { return !processing; },
        customClass: { popup: config.popupClass || '' },
        didOpen: function () {
          bindReturnListeners();
          var root = popup();
          var amountInput = root && root.querySelector('#gift-payment-amount');
          if (amountInput && state.status === 'pending') amountInput.addEventListener('input', function () { updateAmount(amountInput.value); });

          var copyBtn = root && root.querySelector('#gift-payment-copy-content');
          if (copyBtn) {
            copyBtn.addEventListener('click', function () {
              copyText(transferContent()).then(function () {
                var old = copyBtn.textContent;
                copyBtn.textContent = '✓ Đã sao chép nội dung!';
                global.setTimeout(function () { if (copyBtn) copyBtn.textContent = old; }, 1800);
              });
            });
          }

          if (state.status === 'checking') {
            setAction('checking');
            setStatus('Đã khôi phục phiên đang kiểm tra giao dịch…');
            schedulePoll(0);
          } else if (state.status === 'paid') {
            setPayboxCompact(true);
            if (autoProcessPaid) {
              processPaid();
            } else {
              setAction('retry');
              setStatus('Đã nhận thanh toán. Bạn có thể bấm nút bên dưới để tạo link quà ngay.', 'gift-payment-status gift-payment-success');
            }
          } else {
            setAction(manualStart ? 'confirm' : '');
            setStatus(resumed ? 'Đã khôi phục mã QR. Chỉ kiểm tra khi bạn bấm xác nhận.' : 'Sẵn sàng nhận thanh toán.');
            if (!manualStart) beginChecking();
          }
        },
        willClose: function () {
          clearPoll();
          stopProgressTrickle();
          unbindReturnListeners();
          // Keep pending/checking/paid state so a reload or bank-app return can recover it.
          if (!closedForCompletion && !processing) persist();
        }
      });
    }

    function schedulePoll(delay) { clearPoll(); pollTimer = global.setTimeout(checkPayment, delay); }

    function beginChecking() {
      if (!state || processing) return;
      if (isExpired()) {
        state.status = 'expired';
        persist();
        setAction('');
        setStatus('Phiên thanh toán đã hết hạn. Hãy tạo mã QR mới.', 'gift-payment-status gift-payment-error');
        return;
      }
      checkAttempts = 0;
      state.status = 'checking';
      state.checkStartedAt = Date.now();
      persist();
      setAction('checking');
      setStatus('Đang kiểm tra giao dịch…');
      schedulePoll(0);
    }

    function processPaid() {
      if (!state || state.status !== 'paid' || processing) return;
      processing = true;
      activeProgressApi = { setProgress: setProgress, clearProgress: clearProgress };
      setAction('');
      setCancelVisible(false);
      setPayboxCompact(true);
      setStatus('✓ Thanh toán thành công! Đang tạo link quà cho bạn…', 'gift-payment-status gift-payment-success');
      startProgressTrickle();
      var paidSnapshot = copy(state);
      Promise.resolve(config.onPaid(paidSnapshot)).then(function (result) {
        var failed = result === false || (result && typeof result === 'object' && result.ok === false);
        if (failed) {
          var reason = (result && typeof result === 'object' && result.message)
            ? String(result.message)
            : 'Đã nhận thanh toán nhưng chưa tạo được quà. Bạn có thể thử tạo lại link.';
          processing = false;
          persist();
          clearProgress();
          setCancelVisible(true);
          setAction('retry');
          setStatus(reason, 'gift-payment-status gift-payment-error');
          return;
        }
        if (popup() && popup().querySelector('#gift-payment-progress')) {
          setProgress(100, 'Tạo link quà thành công!');
          setStatus('✓ Hoàn tất tạo link quà!', 'gift-payment-status gift-payment-success');
          global.setTimeout(function () {
            processing = false;
            complete();
            if (swal.close) {
              var cur = popup();
              if (cur && cur.querySelector('#gift-payment-progress')) swal.close();
            }
          }, 420);
        } else {
          processing = false;
          complete();
        }
      }).catch(function (err) {
        if (global.console && global.console.error) global.console.error('[GiftPayment] onPaid failed:', err);
        var reason = (err && err.message)
          ? String(err.message)
          : 'Đã nhận thanh toán nhưng chưa tạo được quà. Bạn có thể thử tạo lại link.';
        processing = false;
        persist();
        clearProgress();
        setCancelVisible(true);
        setAction('retry');
        setStatus(reason, 'gift-payment-status gift-payment-error');
      });
    }

    function checkPayment() {
      if (!state || !popup() || processing || inFlight || state.status !== 'checking') return;
      if (isExpired()) {
        state.status = 'expired';
        persist();
        setAction('');
        setStatus('Phiên thanh toán đã hết hạn. Hãy tạo mã QR mới.', 'gift-payment-status gift-payment-error');
        return;
      }
      inFlight = true;
      checkAttempts += 1;
      request(config.statusUrl(state), requestTimeoutMs).then(function (data) {
        inFlight = false;
        if (!state || state.status !== 'checking') return;
        if (!config.isPaid(data, state)) {
          if (typeof config.onUnpaid === 'function') {
            var message = config.onUnpaid(data, state);
            if (message) {
              var suffix = checkAttempts > 1 ? ' (đang tự động kiểm tra lần ' + checkAttempts + '…)' : '';
              setStatus(String(message) + suffix, 'gift-payment-status gift-payment-error');
            }
          }
          if (popup()) schedulePoll(pollIntervalMs);
          return;
        }
        state.status = 'paid';
        persist();
        processPaid();
      }).catch(function () {
        inFlight = false;
        if (state && state.status === 'checking' && popup()) {
          setStatus('Kết nối hơi chậm, đang tự động kiểm tra lại (lần ' + checkAttempts + ')…');
          schedulePoll(pollIntervalMs);
        }
      });
    }

    /**
     * Smart Paid-ID Rescue: if a customer already paid on SePay (e.g. killed tab)
     * before gift.save completed, verify their Donate ID on SePay and let them
     * finish creating the gift immediately without paying twice.
     */
    function rescue(donateId) {
      var key = String(donateId || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!key) return Promise.resolve({ handled: false });
      var minAmt = Number(config.minAmount) || 0;
      var probeState = {
        version: VERSION,
        giftId: config.giftId || '',
        donateId: key,
        amount: minAmt,
        status: 'paid',
        createdAt: Date.now(),
        expiresAt: Date.now() + expiresInMs
      };
      return request(config.statusUrl(probeState), requestTimeoutMs).then(function (data) {
        var rows = Array.isArray(data) ? data : [];
        var maxSingle = rows.reduce(function (best, r) {
          return (r && r.paid === true) ? Math.max(best, parseAmount(r['Số tiền'])) : best;
        }, 0);
        if (maxSingle >= minAmt && maxSingle > 0) {
          probeState.amount = maxSingle;
          return swal.fire({
            icon: 'success',
            title: 'Đã xác nhận thanh toán #' + key + ' (' + maxSingle.toLocaleString('vi-VN') + 'đ)!',
            html: 'Hệ thống đã nhận chuyển khoản nhưng quà chưa kịp lưu do bị thoát trình duyệt.<br><br>Hãy đảm bảo bạn đã điền nội dung &amp; chọn ảnh trên trang, rồi bấm <b>Hoàn tất &amp; Tạo link ngay</b> (<b>không cần chuyển khoản lại</b>).',
            showCancelButton: true,
            confirmButtonText: 'Hoàn tất & Tạo link ngay',
            cancelButtonText: 'Để mình kiểm tra lại nội dung'
          }).then(function (ask) {
            if (!ask.isConfirmed) return { handled: true, ok: false };
            state = probeState;
            persist();
            open(true, true);
            return { handled: true, ok: true };
          });
        }
        if (maxSingle > 0 && maxSingle < minAmt) {
          return swal.fire(
            'Giao dịch chưa đủ mức tối thiểu',
            'Hệ thống đã nhận ' + maxSingle.toLocaleString('vi-VN') + 'đ cho mã #' + key + ', thấp hơn mức tối thiểu ' + minAmt.toLocaleString('vi-VN') + 'đ. Vui lòng liên hệ hỗ trợ hoặc chuyển đúng số tiền tối thiểu.',
            'warning'
          ).then(function () { return { handled: true, ok: false }; });
        }
        return { handled: false };
      }).catch(function () {
        return { handled: false };
      });
    }

    function start() {
      if (state && (state.status === 'pending' || state.status === 'checking' || state.status === 'paid') && !isExpired()) {
        open(true);
        return copy(state);
      }
      var saved = load(config.storageKey);
      if (saved && saved.giftId === (config.giftId || '') && saved.status !== 'expired' && saved.expiresAt && Date.now() < saved.expiresAt) {
        state = saved;
        open(true);
        return copy(state);
      }
      state = {
        version: VERSION,
        giftId: config.giftId || '',
        donateId: config.createDonationId(),
        amount: Number(config.minAmount) || 0,
        status: 'pending',
        createdAt: Date.now(),
        expiresAt: Date.now() + expiresInMs
      };
      persist();
      open(false);
      return copy(state);
    }

    function resume() {
      if (state) return false;
      var saved = load(config.storageKey);
      if (!saved || saved.giftId !== (config.giftId || '') || saved.status === 'expired') return false;
      state = saved;
      if (isExpired()) { state.status = 'expired'; persist(); return false; }
      open(true);
      return true;
    }

    function cancel() { clearPoll(); stopProgressTrickle(); unbindReturnListeners(); inFlight = false; state = null; processing = false; remove(config.storageKey); }
    function complete() { clearPoll(); stopProgressTrickle(); unbindReturnListeners(); inFlight = false; closedForCompletion = true; state = null; processing = false; remove(config.storageKey); }

    return {
      start: start,
      resume: resume,
      rescue: rescue,
      cancel: cancel,
      complete: complete,
      setProgress: setProgress,
      clearProgress: clearProgress,
      snapshot: function () { return state ? copy(state) : null; }
    };
  }

  global.GiftPayment = {
    version: VERSION,
    create: create,
    setProgress: function (percent, label) {
      if (activeProgressApi && activeProgressApi.setProgress) {
        activeProgressApi.setProgress(percent, label);
        return;
      }
      var root = global.Swal && global.Swal.getPopup && global.Swal.getPopup();
      renderProgressOnPopup(root, percent, label);
    },
    clearProgress: function () {
      if (activeProgressApi && activeProgressApi.clearProgress) {
        activeProgressApi.clearProgress();
        return;
      }
      var root = global.Swal && global.Swal.getPopup && global.Swal.getPopup();
      var box = root && root.querySelector('#gift-payment-progress');
      if (box) box.remove();
    }
  };
})(window);
