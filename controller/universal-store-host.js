/**
 * Universal store combobox UI, switch confirmation, board preview shell (cloud mode).
 */
(function (root) {
  'use strict';

  const QMS = (root.QMS = root.QMS || {});
  QMS.Controller = QMS.Controller || {};

  const Universal = function () {
    return QMS.Controller.UniversalStorePicker;
  };
  const StoreList = function () {
    return QMS.Controller.StoreList;
  };
  const BoardPreview = function () {
    return QMS.Controller.BoardPreview;
  };

  /**
   * @param {{ onStoreCommitted: (storeId: string) => void }} hooks
   */
  function createUniversalStoreHost(hooks) {
    /** @type {Array<{ storeId: string, name?: string, online?: boolean, test?: boolean }>} */
    let cloudRows = [];
    /** @type {Set<string>} */
    let enabledIds = new Set();
    let committedStoreId = '';
    /** @type {string | null} */
    let pendingStoreId = null;
    let menuMode = 'list';
    let layoutPreviewRaf = 0;

    const els = {
      heroId: document.getElementById('current-store-id'),
      heroOffline: document.getElementById('hero-board-offline'),
      combobox: document.getElementById('store-combobox'),
      trigger: document.getElementById('store-combobox-trigger'),
      list: document.getElementById('store-combobox-list'),
      hiddenSelect: document.getElementById('fld-store'),
      switchModal: document.getElementById('switch-store-modal'),
      switchFrom: document.getElementById('switch-store-from'),
      switchTo: document.getElementById('switch-store-to'),
      switchConfirm: document.getElementById('btn-switch-confirm'),
      switchCancel: document.getElementById('btn-switch-cancel'),
      boardOfficialUrl: document.getElementById('board-official-url'),
      boardEmbedHint: document.getElementById('board-preview-embed-hint'),
      boardIframe: document.getElementById('board-preview-iframe'),
      boardScaler: document.getElementById('board-preview-scaler'),
      boardStage: document.getElementById('board-preview-stage'),
      boardLiveWarning: document.getElementById('board-preview-live-warning'),
      boardLiveWarningInline: document.getElementById('board-preview-live-warning-inline'),
      boardPreviewEmpty: document.getElementById('board-preview-empty'),
    };

    function isPreviewDemoMode() {
      try {
        if (new URLSearchParams(window.location.search).get('preview') === 'demo') {
          return true;
        }
        const host = window.location.hostname;
        if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
          return true;
        }
      } catch (e) {
        return false;
      }
      return false;
    }

    function normalizeStoreId(raw) {
      return Universal().normalizeStoreId(raw);
    }

    function syncHiddenSelect(storeId) {
      if (!(els.hiddenSelect instanceof HTMLSelectElement)) {
        return;
      }
      const id = normalizeStoreId(storeId);
      const SL = StoreList();
      let rows = SL ? SL.mergePinnedStore(cloudRows, id) : cloudRows.slice();
      if (SL && SL.filterStoresForUniversalPicker) {
        rows = SL.filterStoresForUniversalPicker(rows);
      }
      if (id && !rows.some(function (s) { return s.storeId === id; })) {
        rows.push({
          storeId: id,
          name: id,
          online: false,
          test: id.indexOf('zz-qa-') === 0,
        });
      }
      if (SL) {
        rows = SL.sortStoresByStoreId(rows);
      }
      els.hiddenSelect.innerHTML = '';
      rows.forEach(function (store) {
        const opt = document.createElement('option');
        opt.value = store.storeId;
        const meta = SL ? SL.formatStoreOptionMeta(store) : { text: store.storeId, onlineClass: 'store-offline' };
        opt.textContent = meta.text;
        opt.className = meta.onlineClass || 'store-offline';
        els.hiddenSelect.appendChild(opt);
      });
      els.hiddenSelect.value = id;
    }

    function measureBoardPreviewScale() {
      const BP = BoardPreview();
      if (!BP || !els.boardScaler) {
        return 0;
      }
      const panel = document.getElementById('board-preview-details');
      let panelBottom = 0;
      if (panel instanceof HTMLElement) {
        panelBottom = panel.getBoundingClientRect().bottom;
      }
      return BP.computeBoardPreviewScale({
        scalerWidth: els.boardScaler.clientWidth,
        viewportHeight: window.innerHeight,
        scalerTop: els.boardScaler.getBoundingClientRect().top,
        panelBottom: panelBottom,
      });
    }

    function layoutBoardPreviewFrame() {
      const BP = BoardPreview();
      if (!BP || !els.boardScaler || !els.boardStage || !(els.boardIframe instanceof HTMLIFrameElement)) {
        return;
      }
      const scale = measureBoardPreviewScale();
      if (scale <= 0) {
        return;
      }
      const roundedScale = Math.round(scale * 10000) / 10000;
      els.boardStage.style.transform = 'scale(' + roundedScale + ')';
      els.boardScaler.style.height = Math.round(BP.BOARD_FRAME_HEIGHT * roundedScale) + 'px';
    }

    function scheduleBoardPreviewLayout() {
      if (layoutPreviewRaf) {
        return;
      }
      layoutPreviewRaf = window.requestAnimationFrame(function () {
        layoutPreviewRaf = 0;
        layoutBoardPreviewFrame();
      });
    }

    function urlStoreParamBlocksUniversal() {
      const U = Universal();
      return U && U.isBlockedUrlStoreParam ? U.isBlockedUrlStoreParam(readUrlStore()) : false;
    }

    function isUrlStoreMenuLocked() {
      return urlStoreParamBlocksUniversal();
    }

    function syncUrlStoreMenuLock() {
      const locked = isUrlStoreMenuLocked();
      if (els.trigger) {
        els.trigger.disabled = locked;
        if (locked) {
          els.trigger.setAttribute('disabled', '');
        } else {
          els.trigger.removeAttribute('disabled');
        }
        els.trigger.setAttribute('aria-disabled', locked ? 'true' : 'false');
      }
      if (els.combobox) {
        els.combobox.dataset.urlStoreBlocked = locked ? '1' : '0';
        if (locked) {
          setComboboxOpen(false);
        }
      }
    }

    function clearBoardPreviewIframe() {
      if (!(els.boardIframe instanceof HTMLIFrameElement)) {
        return;
      }
      els.boardIframe.removeAttribute('data-preview-src');
      els.boardIframe.src = 'about:blank';
      if (els.boardPreviewEmpty) {
        els.boardPreviewEmpty.hidden = false;
      }
    }

    function updateBoardPreview(storeId) {
      const BP = BoardPreview();
      const U = Universal();
      if (!BP || !U) {
        return;
      }
      const id = normalizeStoreId(storeId);
      const demo = isPreviewDemoMode();
      const canEmbed = BP.canEmbedBoardPreview(id, function (sid) {
        return U.canOperateStore(sid);
      });
      const official = canEmbed ? BP.buildCloudBoardPreviewUrl(id) : '';
      if (els.boardOfficialUrl) {
        els.boardOfficialUrl.textContent = official || '—';
      }
      const showLiveWarn = canEmbed && !demo;
      if (els.boardLiveWarning) {
        els.boardLiveWarning.hidden = !showLiveWarn;
      }
      if (els.boardLiveWarningInline) {
        els.boardLiveWarningInline.hidden = !showLiveWarn;
      }
      if (els.boardEmbedHint) {
        if (!canEmbed) {
          els.boardEmbedHint.textContent =
            '尚未選擇有效門市：右側不會載入正式雲端看板（避免空店編退回預設門市或佔用連線）。';
          els.boardEmbedHint.setAttribute('data-mode', 'idle');
        } else if (demo) {
          els.boardEmbedHint.textContent =
            '目前為示範預覽（網址帶 ?preview=demo 或本機開發）：內嵌 demo 看板，不佔用門市機上盒。';
          els.boardEmbedHint.setAttribute('data-mode', 'demo');
        } else {
          els.boardEmbedHint.textContent =
            '內嵌正式看板（mode=cloud，負責人 2026-12-17 已確認）：載入後可能讓該店看板連線由此瀏覽器佔用。';
          els.boardEmbedHint.setAttribute('data-mode', 'live');
        }
      }
      if (!(els.boardIframe instanceof HTMLIFrameElement)) {
        return;
      }
      if (!canEmbed) {
        clearBoardPreviewIframe();
        scheduleBoardPreviewLayout();
        return;
      }
      if (els.boardPreviewEmpty) {
        els.boardPreviewEmpty.hidden = true;
      }
      const nextSrc = BP.pickBoardPreviewSrc(id, {
        previewDemo: demo,
        controllerHref: window.location.href,
        canOperateStore: function (sid) {
          return U.canOperateStore(sid);
        },
      });
      if (!nextSrc) {
        clearBoardPreviewIframe();
        scheduleBoardPreviewLayout();
        return;
      }
      if (els.boardIframe.getAttribute('data-preview-src') !== nextSrc) {
        els.boardIframe.setAttribute('data-preview-src', nextSrc);
        els.boardIframe.src = nextSrc;
      }
      scheduleBoardPreviewLayout();
    }

    function renderHero(storeId) {
      const id = normalizeStoreId(storeId);
      if (els.heroId) {
        els.heroId.textContent = id || '—';
        const row = cloudRows.find(function (s) { return s.storeId === id; });
        els.heroId.classList.toggle('is-test', Boolean(row && row.test));
      }
      if (els.heroOffline) {
        const show = Universal().shouldShowBoardOfflineBadge(id, enabledIds);
        els.heroOffline.hidden = !show;
      }
    }

    function renderTriggerLabel(storeId) {
      if (!els.trigger) {
        return;
      }
      const id = normalizeStoreId(storeId);
      const row = cloudRows.find(function (s) { return s.storeId === id; });
      const U = Universal();
      els.trigger.textContent = row ? U.formatUniversalStoreOptionLabel(row) : id || '—';
      syncUrlStoreMenuLock();
    }

    function setComboboxOpen(open) {
      if (!els.combobox || !els.list || !els.trigger) {
        return;
      }
      if (!open && menuMode === 'custom') {
        return;
      }
      els.combobox.dataset.open = open ? '1' : '0';
      els.list.hidden = !open;
      els.trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (!open) {
        menuMode = 'list';
      }
    }

    function showCustomInputPanel() {
      if (isUrlStoreMenuLocked()) {
        return;
      }
      menuMode = 'custom';
      if (!els.list) {
        return;
      }
      els.list.innerHTML = '';
      const li = document.createElement('li');
      li.setAttribute('role', 'none');
      const panel = document.createElement('div');
      panel.className = 'store-custom-panel';
      panel.innerHTML =
        '<p class="store-custom-panel-title">輸入其他店編號</p>' +
        '<input type="text" id="fld-custom-store-id" class="store-custom-input" data-testid="fld-custom-store-id" ' +
        'placeholder="例：s020500" aria-label="店編號" autocomplete="off" spellcheck="false" inputmode="text" />' +
        '<p id="store-custom-error" class="store-custom-error" data-testid="store-custom-error" hidden>格式須為 1 個小寫英文字母加 6 位數字（例：s020500）。</p>' +
        '<div class="store-custom-actions">' +
        '<button type="button" id="btn-custom-submit" class="btn-custom-submit" data-testid="btn-custom-submit">下一步</button>' +
        '<button type="button" id="btn-custom-back" class="btn-custom-back" data-testid="btn-custom-back">返回清單</button>' +
        '</div>';
      li.appendChild(panel);
      els.list.appendChild(li);

      const input = document.getElementById('fld-custom-store-id');
      const err = document.getElementById('store-custom-error');
      const submit = document.getElementById('btn-custom-submit');
      const back = document.getElementById('btn-custom-back');
      const U = Universal();

      if (input instanceof HTMLInputElement) {
        input.focus();
        input.addEventListener('input', function () {
          input.setAttribute('aria-invalid', 'false');
          if (err) {
            err.hidden = true;
          }
        });
      }
      if (submit) {
        submit.addEventListener('click', function () {
          if (!(input instanceof HTMLInputElement)) {
            return;
          }
          const rawInput = String(input.value || '').trim();
          const candidate = normalizeStoreId(rawInput);
          if (!U.isValidManualStoreId(rawInput)) {
            input.setAttribute('aria-invalid', 'true');
            if (err) {
              err.textContent = '格式須為 1 個小寫英文字母加 6 位數字（例：s020500）。';
              err.hidden = false;
            }
            return;
          }
          if (U.isUniversalBlockedStoreId(rawInput)) {
            input.setAttribute('aria-invalid', 'true');
            if (err) {
              err.textContent = U.MSG_STORE_UNIVERSAL_BLOCKED;
              err.hidden = false;
            }
            return;
          }
          onStoreOptionPick(candidate);
        });
      }
      if (back) {
        back.addEventListener('click', function () {
          menuMode = 'list';
          buildOptionList();
        });
      }
    }

    function buildOptionList() {
      if (menuMode === 'custom') {
        return;
      }
      menuMode = 'list';
      if (!els.list) {
        return;
      }
      const U = Universal();
      els.list.innerHTML = '';
      const SL = StoreList();
      let rows = cloudRows.slice();
      if (SL && SL.sortStoresByStoreId) {
        rows = SL.sortStoresByStoreId(rows);
      }
      rows.forEach(function (store) {
        const li = document.createElement('li');
        li.setAttribute('role', 'none');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'store-option';
        btn.setAttribute('role', 'option');
        btn.dataset.storeId = store.storeId;
        btn.setAttribute('data-testid', 'store-option-' + store.storeId);
        btn.setAttribute('aria-selected', store.storeId === committedStoreId ? 'true' : 'false');
        const span = document.createElement('span');
        span.textContent = U.formatUniversalStoreOptionLabel(store);
        btn.appendChild(span);
        if (store.test === true) {
          const badge = document.createElement('span');
          badge.className = 'store-option-badge';
          badge.textContent = '測試';
          btn.appendChild(badge);
        }
        if (store.online) {
          const badge = document.createElement('span');
          badge.className = 'store-option-badge online';
          badge.textContent = '在線';
          btn.appendChild(badge);
        }
        btn.addEventListener('click', function () {
          onStoreOptionPick(store.storeId);
        });
        li.appendChild(btn);
        els.list.appendChild(li);
      });

      const footerLi = document.createElement('li');
      footerLi.setAttribute('role', 'none');
      footerLi.className = 'store-menu-footer';
      const hint = document.createElement('p');
      hint.className = 'store-menu-cloud-hint';
      hint.textContent = '新門市的看板連上雲端後，會自動出現在這個清單。';
      footerLi.appendChild(hint);
      const customBtn = document.createElement('button');
      customBtn.type = 'button';
      customBtn.className = 'store-option-custom';
      customBtn.setAttribute('data-testid', 'store-option-custom');
      customBtn.textContent = '輸入其他店編號';
      customBtn.addEventListener('click', function () {
        if (isUrlStoreMenuLocked()) {
          return;
        }
        showCustomInputPanel();
      });
      footerLi.appendChild(customBtn);
      els.list.appendChild(footerLi);
    }

    function onStoreOptionPick(nextId) {
      if (isUrlStoreMenuLocked()) {
        return;
      }
      const normalized = normalizeStoreId(nextId);
      const U = Universal();
      if (!U.canOperateStore(normalized)) {
        return;
      }
      setComboboxOpen(false);
      menuMode = 'list';
      if (normalized === committedStoreId) {
        return;
      }
      pendingStoreId = normalized;
      if (els.switchFrom) {
        els.switchFrom.textContent = committedStoreId || '尚未選擇';
      }
      if (els.switchTo) {
        els.switchTo.textContent = normalized;
      }
      if (els.switchModal) {
        els.switchModal.hidden = false;
      }
    }

    function cancelPendingSwitch() {
      pendingStoreId = null;
      if (els.switchModal) {
        els.switchModal.hidden = true;
      }
      renderTriggerLabel(committedStoreId);
    }

    /**
     * @param {string} storeId
     * @param {{ skipPersist?: boolean, skipNotify?: boolean }} [opts]
     */
    function applyStore(storeId, opts) {
      if (isUrlStoreMenuLocked()) {
        return;
      }
      const U = Universal();
      const id = normalizeStoreId(storeId);
      if (!U.canOperateStore(id)) {
        return;
      }
      committedStoreId = id;
      pendingStoreId = null;
      renderHero(id);
      renderTriggerLabel(id);
      syncHiddenSelect(id);
      if (!opts || !opts.skipPersist) {
        if (U.persistUniversalLastStore) {
          U.persistUniversalLastStore(window.localStorage, id);
        }
      }
      if (menuMode !== 'custom') {
        buildOptionList();
      }
      if (els.switchModal) {
        els.switchModal.hidden = true;
      }
      updateBoardPreview(id);
      if (!opts || !opts.skipPersist) {
        syncCommittedStoreUrlParam(id);
      }
      if ((!opts || !opts.skipNotify) && hooks && typeof hooks.onStoreCommitted === 'function') {
        hooks.onStoreCommitted(id);
      }
    }

    function wireEvents() {
      if (els.trigger) {
        els.trigger.addEventListener('click', function () {
          if (isUrlStoreMenuLocked()) {
            return;
          }
          const open = els.combobox && els.combobox.dataset.open === '1';
          setComboboxOpen(!open);
          if (!open) {
            buildOptionList();
          }
        });
      }
      document.addEventListener('click', function (ev) {
        if (!els.combobox || els.combobox.dataset.open !== '1') {
          return;
        }
        const target = ev.target;
        if (target instanceof Node && els.combobox.contains(target)) {
          return;
        }
        setComboboxOpen(false);
      });
      if (els.switchConfirm) {
        els.switchConfirm.addEventListener('click', function () {
          const U = Universal();
          const next = U.applyStoreSwitchDecision({
            action: 'confirm',
            pendingId: pendingStoreId || '',
            committedId: committedStoreId,
          });
          applyStore(next);
        });
      }
      if (els.switchCancel) {
        els.switchCancel.addEventListener('click', cancelPendingSwitch);
      }
      if (els.switchModal) {
        els.switchModal.addEventListener('click', function (ev) {
          if (ev.target === els.switchModal) {
            cancelPendingSwitch();
          }
        });
      }
      window.addEventListener('resize', scheduleBoardPreviewLayout, { passive: true });
      window.addEventListener('scroll', scheduleBoardPreviewLayout, { passive: true });
      if (els.boardIframe instanceof HTMLIFrameElement) {
        els.boardIframe.addEventListener('load', scheduleBoardPreviewLayout);
      }
      if (typeof ResizeObserver !== 'undefined' && els.boardScaler) {
        const ro = new ResizeObserver(scheduleBoardPreviewLayout);
        ro.observe(els.boardScaler);
        if (els.boardScaler.parentElement) {
          ro.observe(els.boardScaler.parentElement);
        }
      }
      const previewDetails = document.getElementById('board-preview-details');
      if (previewDetails) {
        previewDetails.addEventListener('toggle', scheduleBoardPreviewLayout);
      }
    }

    function readSavedStore() {
      try {
        return localStorage.getItem(Universal().LAST_STORE_STORAGE_KEY) || '';
      } catch (e) {
        return '';
      }
    }

    function readUrlStore() {
      try {
        return new URLSearchParams(window.location.search).get('store') || '';
      } catch (e) {
        return '';
      }
    }

    function syncCommittedStoreUrlParam(storeId) {
      if (isUrlStoreMenuLocked()) {
        return;
      }
      try {
        const url = new URL(window.location.href);
        const id = normalizeStoreId(storeId);
        if (id) {
          url.searchParams.set('store', id);
        } else {
          url.searchParams.delete('store');
        }
        const nextHref = url.pathname + url.search + url.hash;
        window.history.replaceState(window.history.state, '', nextHref);
      } catch (e) {
        /* ignore */
      }
    }

    return {
      isActive: function () {
        return Boolean(els.combobox);
      },
      wireEvents: wireEvents,
      setCloudStores: function (stores, selectedId) {
        const SL = StoreList();
        const U = Universal();
        cloudRows = SL && SL.filterStoresForUniversalPicker ? SL.filterStoresForUniversalPicker(stores || []) : stores || [];
        enabledIds = new Set(cloudRows.map(function (s) { return s.storeId; }));
        if (menuMode === 'custom') {
          syncUrlStoreMenuLock();
          return;
        }
        syncUrlStoreMenuLock();
        if (urlStoreParamBlocksUniversal()) {
          committedStoreId = '';
          renderHero('');
          renderTriggerLabel('');
          syncHiddenSelect('');
          if (menuMode !== 'custom') {
            buildOptionList();
          }
          clearBoardPreviewIframe();
          return;
        }
        const keep = normalizeStoreId(selectedId || committedStoreId);
        let nextId = keep;
        if (!nextId || !U.canOperateStore(nextId)) {
          nextId = '';
        }
        if (nextId && !enabledIds.has(nextId) && !U.isValidManualStoreId(nextId)) {
          nextId = '';
        }
        if (!nextId) {
          nextId = U.resolveInitialUniversalStoreId({
            urlStore: readUrlStore(),
            savedStore: readSavedStore(),
            enabledStores: cloudRows,
          });
        }
        const prevId = committedStoreId;
        if (nextId && U.canOperateStore(nextId)) {
          committedStoreId = nextId;
        }
        renderHero(committedStoreId);
        renderTriggerLabel(committedStoreId);
        syncHiddenSelect(committedStoreId);
        if (menuMode !== 'custom') {
          buildOptionList();
        }
        updateBoardPreview(committedStoreId);
        if (committedStoreId && committedStoreId !== prevId && hooks) {
          if (prevId && typeof hooks.onStoreCommitted === 'function') {
            hooks.onStoreCommitted(committedStoreId);
          } else if (!prevId && typeof hooks.onInitialStoreResolved === 'function') {
            hooks.onInitialStoreResolved(committedStoreId);
          }
        }
      },
      bootstrap: function () {
        if (urlStoreParamBlocksUniversal()) {
          clearBoardPreviewIframe();
          return;
        }
        const U = Universal();
        const initial = U.resolveInitialUniversalStoreId({
          urlStore: readUrlStore(),
          savedStore: readSavedStore(),
          enabledStores: cloudRows,
        });
        if (!initial) {
          clearBoardPreviewIframe();
          return;
        }
        applyStore(initial, {
          skipPersist: Boolean(readUrlStore()),
          skipNotify: true,
        });
      },
      applyStoreDirect: function (storeId, opts) {
        applyStore(storeId, opts);
      },
      getCommittedStoreId: function () {
        return committedStoreId;
      },
      openStoreMenu: function () {
        if (isUrlStoreMenuLocked()) {
          return;
        }
        buildOptionList();
        setComboboxOpen(true);
      },
      promptSwitchTo: function (storeId) {
        onStoreOptionPick(storeId);
      },
      confirmSwitch: function () {
        if (els.switchConfirm) {
          els.switchConfirm.click();
        }
      },
      cancelSwitch: function () {
        cancelPendingSwitch();
      },
      layoutBoardPreview: scheduleBoardPreviewLayout,
      syncUrlStoreMenuLock: syncUrlStoreMenuLock,
    };
  }

  QMS.Controller.UniversalStoreHost = {
    createUniversalStoreHost: createUniversalStoreHost,
  };
})(typeof window !== 'undefined' ? window : globalThis);