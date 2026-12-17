(function () {
  'use strict';

  const STORAGE_KEY = 'universal-controller-mock-last-store';
  const STORE_ID_PATTERN = /^[a-z]\d{6}$/;
  const PROD_BOARD_URL_BASE = 'https://ultronservice.github.io/milksha-demo/';
  const BOARD_FRAME_WIDTH = 1080;
  const BOARD_FRAME_HEIGHT = 1920;

  /** @type {readonly { id: string; label: string; isTest?: boolean; online?: boolean }[]} */
  const STORES = [
    { id: 's030540', label: 's030540', online: true },
    { id: 's030570', label: 's030570', online: true },
    { id: 's030580', label: 's030580', online: false },
    { id: 's040290', label: 's040290', online: true },
    { id: 's020500', label: 's020500', online: true },
    { id: 'zz-qa-store-a', label: '測試門市 zz-qa-store-a', isTest: true, online: false },
  ];

  /** @type {Record<string, { prep: string[]; ready: string[] }>} */
  const MOCK_TICKETS = {
    's030540': { prep: ['1042', '1043'], ready: ['1038', '1039'] },
    's030570': { prep: ['2101'], ready: ['2098', '2099', '2100'] },
    's030580': { prep: ['3055'], ready: ['3052'] },
    's040290': { prep: [], ready: ['8801'] },
    's020500': { prep: ['2003', '2004'], ready: ['2001', '2002'] },
    'zz-qa-store-a': { prep: ['QA-01'], ready: [] },
  };

  const els = {
    heroId: document.getElementById('current-store-id'),
    heroOffline: document.getElementById('hero-board-offline'),
    combobox: document.getElementById('store-combobox'),
    trigger: document.getElementById('store-combobox-trigger'),
    list: document.getElementById('store-combobox-list'),
    rememberLine: document.getElementById('remember-line'),
    listPrep: document.getElementById('list-prep'),
    listReady: document.getElementById('list-ready'),
    routeLine: document.getElementById('transport-route'),
    onlineLine: document.getElementById('online-state'),
    pill: document.getElementById('connection-status-pill'),
    pillLabel: document.getElementById('connection-status-pill-label'),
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
  };

  /** @type {string} */
  let committedStoreId = 's020500';
  /** @type {string | null} */
  let pendingStoreId = null;
  /** @type {'list' | 'custom'} */
  let menuMode = 'list';

  /**
   * @returns {boolean}
   */
  function isPreviewDemoMode() {
    try {
      return new URLSearchParams(window.location.search).get('preview') === 'demo';
    } catch {
      return false;
    }
  }

  /**
   * @param {string} storeId
   * @returns {string}
   */
  function buildProductionBoardUrl(storeId) {
    const url = new URL(PROD_BOARD_URL_BASE);
    url.searchParams.set('mode', 'cloud');
    url.searchParams.set('motion', 'on');
    url.searchParams.set('store', storeId);
    return url.href;
  }

  /**
   * @param {string} storeId
   * @returns {string}
   */
  function buildDemoBoardIframeSrc(storeId) {
    const url = new URL('../../index.html', window.location.href);
    url.searchParams.set('demo', '1');
    url.searchParams.set('mode', 'local');
    url.searchParams.set('orientation', 'portrait');
    url.searchParams.set('motion', 'on');
    url.searchParams.set('store', storeId);
    return url.href;
  }

  function measureBoardPreviewScale() {
    if (!els.boardScaler) {
      return 0;
    }
    const width = els.boardScaler.clientWidth;
    if (width <= 0) {
      return 0;
    }
    const scalerTop = els.boardScaler.getBoundingClientRect().top;
    const viewportRoom = Math.max(160, window.innerHeight - scalerTop - 12);
    const panel = document.getElementById('board-preview-details');
    let panelRoom = viewportRoom;
    if (panel instanceof HTMLElement) {
      const panelBottom = panel.getBoundingClientRect().bottom;
      const inPanel = Math.max(120, panelBottom - scalerTop - 8);
      panelRoom = Math.min(viewportRoom, inPanel);
    }
    const scaleByWidth = width / BOARD_FRAME_WIDTH;
    const scaleByHeight = panelRoom / BOARD_FRAME_HEIGHT;
    return Math.min(scaleByWidth, scaleByHeight);
  }

  let layoutPreviewRaf = 0;

  function layoutBoardPreviewFrame() {
    if (!els.boardScaler || !els.boardStage || !(els.boardIframe instanceof HTMLIFrameElement)) {
      return;
    }
    const scale = measureBoardPreviewScale();
    if (scale <= 0) {
      return;
    }
    const roundedScale = Math.round(scale * 10000) / 10000;
    els.boardStage.style.transform = 'scale(' + roundedScale + ')';
    els.boardScaler.style.height = Math.round(BOARD_FRAME_HEIGHT * roundedScale) + 'px';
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

  /**
   * @param {string} storeId
   */
  function updateBoardPreview(storeId) {
    const official = buildProductionBoardUrl(storeId);
    if (els.boardOfficialUrl) {
      els.boardOfficialUrl.textContent = official;
    }
    const demo = isPreviewDemoMode();
    if (els.boardLiveWarning) {
      els.boardLiveWarning.hidden = demo;
    }
    if (els.boardEmbedHint) {
      if (demo) {
        els.boardEmbedHint.textContent =
          '目前為示範預覽（網址帶 ?preview=demo）：內嵌同 repo 的 ?demo=1&mode=local 看板，不連雲端、不佔用門市機上盒。';
        els.boardEmbedHint.setAttribute('data-mode', 'demo');
      } else {
        els.boardEmbedHint.textContent =
          '內嵌上方正式網址（mode=cloud）；開啟本頁即可能讓該店看板身分由此瀏覽器佔用。';
        els.boardEmbedHint.setAttribute('data-mode', 'live');
      }
    }
    if (!(els.boardIframe instanceof HTMLIFrameElement)) {
      return;
    }
    const nextSrc = demo ? buildDemoBoardIframeSrc(storeId) : official;
    if (els.boardIframe.getAttribute('data-mock-src') !== nextSrc) {
      els.boardIframe.setAttribute('data-mock-src', nextSrc);
      els.boardIframe.src = nextSrc;
    }
    scheduleBoardPreviewLayout();
  }

  /**
   * @param {string} storeId
   * @returns {{ id: string; label: string; isTest?: boolean; online?: boolean } | undefined}
   */
  function findListedStore(storeId) {
    return STORES.find((s) => s.id === storeId);
  }

  /**
   * @param {string} raw
   * @returns {string}
   */
  function normalizeStoreId(raw) {
    return String(raw || '').trim().toLowerCase();
  }

  /**
   * @param {string} storeId
   * @returns {boolean}
   */
  function isValidCustomStoreId(storeId) {
    return STORE_ID_PATTERN.test(normalizeStoreId(storeId));
  }

  /**
   * @param {string} storeId
   * @returns {boolean}
   */
  function isListedStore(storeId) {
    return Boolean(findListedStore(storeId));
  }

  /**
   * @param {string} storeId
   * @returns {boolean}
   */
  function isSelectableStoreId(storeId) {
    const id = normalizeStoreId(storeId);
    if (!id) {
      return false;
    }
    if (isListedStore(id)) {
      return true;
    }
    return isValidCustomStoreId(id);
  }

  /**
   * @returns {string}
   */
  function readInitialStoreId() {
    try {
      const params = new URLSearchParams(window.location.search);
      const fromUrl = normalizeStoreId(params.get('store') || '');
      if (fromUrl && isSelectableStoreId(fromUrl)) {
        return fromUrl;
      }
    } catch {
      /* ignore */
    }
    try {
      const saved = normalizeStoreId(localStorage.getItem(STORAGE_KEY) || '');
      if (saved && isSelectableStoreId(saved)) {
        return saved;
      }
    } catch {
      /* ignore */
    }
    return 's020500';
  }

  /**
   * @param {string} storeId
   */
  function persistStore(storeId) {
    try {
      localStorage.setItem(STORAGE_KEY, storeId);
    } catch {
      /* ignore */
    }
    const saved = (() => {
      try {
        return localStorage.getItem(STORAGE_KEY);
      } catch {
        return null;
      }
    })();
    if (els.rememberLine) {
      els.rememberLine.textContent =
        saved === storeId
          ? '已記住本次選擇的門市（存在本機瀏覽器；正式版將由雲端門市清單搭配相同機制）。'
          : '無法寫入本機記憶（試作仍可使用，重新整理後可能還原預設）。';
    }
  }

  /**
   * @param {string} storeId
   */
  function renderLists(storeId) {
    const data = MOCK_TICKETS[storeId] || { prep: [], ready: [] };
    if (els.listPrep) {
      els.listPrep.innerHTML = data.prep.map((n) => `<li>${n}</li>`).join('') || '<li class="hint">—</li>';
    }
    if (els.listReady) {
      els.listReady.innerHTML = data.ready.map((n) => `<li>${n}</li>`).join('') || '<li class="hint">—</li>';
    }
  }

  /**
   * @param {string} storeId
   */
  function renderConnectionMock(storeId) {
    const listed = findListedStore(storeId);
    const unlisted = !listed;
    const online = Boolean(listed && listed.online);
    if (els.pill) {
      els.pill.setAttribute('data-mock-connected', online ? '1' : '0');
    }
    if (els.pillLabel) {
      if (unlisted) {
        els.pillLabel.textContent = '試作示意 · 看板尚未連線';
      } else {
        els.pillLabel.textContent = online ? '試作示意 · 看板在線' : '試作示意 · 看板離線';
      }
    }
    if (els.routeLine) {
      els.routeLine.textContent = '路由：試作（未連線）· 門市 ' + storeId;
    }
    if (els.onlineLine) {
      if (unlisted) {
        els.onlineLine.textContent =
          '示意狀態：此店編尚未出現在雲端門市清單，看板連上後會自動列入選單（假資料）。';
      } else if (online) {
        els.onlineLine.textContent = '示意狀態：已選門市，看板心跳正常（假資料）。';
      } else {
        els.onlineLine.textContent = '示意狀態：已選門市，看板無心跳（假資料）。';
      }
    }
  }

  /**
   * @param {string} storeId
   */
  function renderHero(storeId) {
    const store = findListedStore(storeId);
    if (!els.heroId) {
      return;
    }
    els.heroId.textContent = storeId;
    els.heroId.classList.toggle('is-test', Boolean(store && store.isTest));
    if (els.heroOffline) {
      const showOffline = !isListedStore(storeId);
      els.heroOffline.hidden = !showOffline;
    }
  }

  /**
   * @param {string} storeId
   */
  function renderTriggerLabel(storeId) {
    const store = findListedStore(storeId);
    if (!els.trigger) {
      return;
    }
    const label = store ? (store.isTest ? store.label : store.id) : storeId;
    els.trigger.textContent = label;
  }

  function showCustomInputPanel() {
    menuMode = 'custom';
    if (!els.list) {
      return;
    }
    els.list.innerHTML = '';
    const li = document.createElement('li');
    li.setAttribute('role', 'none');
    const panel = document.createElement('div');
    panel.className = 'store-custom-panel';
    panel.id = 'store-custom-panel';
    panel.innerHTML =
      '<p class="store-custom-panel-title">輸入其他店編號</p>' +
      '<input type="text" id="fld-custom-store-id" class="store-custom-input" ' +
      'placeholder="例：s020500" aria-label="店編號" autocomplete="off" spellcheck="false" inputmode="text" />' +
      '<p id="store-custom-error" class="store-custom-error" hidden>格式須為 1 個小寫英文字母加 6 位數字（例：s020500）。</p>' +
      '<div class="store-custom-actions">' +
      '<button type="button" id="btn-custom-submit" class="btn-custom-submit">下一步</button>' +
      '<button type="button" id="btn-custom-back" class="btn-custom-back">返回清單</button>' +
      '</div>';
    li.appendChild(panel);
    els.list.appendChild(li);

    const input = document.getElementById('fld-custom-store-id');
    const err = document.getElementById('store-custom-error');
    const submit = document.getElementById('btn-custom-submit');
    const back = document.getElementById('btn-custom-back');

    if (input instanceof HTMLInputElement) {
      input.focus();
      input.addEventListener('input', () => {
        input.setAttribute('aria-invalid', 'false');
        if (err) {
          err.hidden = true;
        }
      });
    }
    if (submit) {
      submit.addEventListener('click', () => {
        if (!(input instanceof HTMLInputElement)) {
          return;
        }
        const candidate = normalizeStoreId(input.value);
        if (!isValidCustomStoreId(candidate)) {
          input.setAttribute('aria-invalid', 'true');
          if (err) {
            err.hidden = false;
          }
          return;
        }
        onStoreOptionPick(candidate);
      });
    }
    if (back) {
      back.addEventListener('click', () => {
        menuMode = 'list';
        buildOptionList();
      });
    }
  }

  function buildOptionList() {
    menuMode = 'list';
    if (!els.list) {
      return;
    }
    els.list.innerHTML = '';
    STORES.forEach((store) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'none');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'store-option';
      btn.setAttribute('role', 'option');
      btn.dataset.storeId = store.id;
      btn.setAttribute('aria-selected', store.id === committedStoreId ? 'true' : 'false');
      if (store.id === committedStoreId) {
        btn.setAttribute('aria-current', 'true');
      }
      const span = document.createElement('span');
      span.textContent = store.isTest ? store.label : store.id;
      btn.appendChild(span);
      if (store.isTest) {
        const badge = document.createElement('span');
        badge.className = 'store-option-badge';
        badge.textContent = '測試';
        btn.appendChild(badge);
      } else if (store.online) {
        const badge = document.createElement('span');
        badge.className = 'store-option-badge online';
        badge.textContent = '在線';
        btn.appendChild(badge);
      }
      btn.addEventListener('click', () => {
        onStoreOptionPick(store.id);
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
    customBtn.textContent = '輸入其他店編號';
    customBtn.addEventListener('click', () => {
      showCustomInputPanel();
    });
    footerLi.appendChild(customBtn);
    els.list.appendChild(footerLi);
  }

  function setComboboxOpen(open) {
    if (!els.combobox || !els.list || !els.trigger) {
      return;
    }
    els.combobox.dataset.open = open ? '1' : '0';
    els.list.hidden = !open;
    els.trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (!open) {
      menuMode = 'list';
    }
  }

  /**
   * @param {string} nextId
   */
  function onStoreOptionPick(nextId) {
    const normalized = normalizeStoreId(nextId);
    if (!isSelectableStoreId(normalized)) {
      return;
    }
    setComboboxOpen(false);
    menuMode = 'list';
    if (normalized === committedStoreId) {
      return;
    }
    pendingStoreId = normalized;
    if (els.switchFrom) {
      els.switchFrom.textContent = committedStoreId;
    }
    if (els.switchTo) {
      els.switchTo.textContent = normalized;
    }
    if (els.switchModal) {
      els.switchModal.hidden = false;
    }
  }

  /**
   * @param {string} storeId
   * @param {{ skipPersist?: boolean }} [opts]
   */
  function applyStore(storeId, opts) {
    const id = normalizeStoreId(storeId);
    if (!isSelectableStoreId(id)) {
      return;
    }
    committedStoreId = id;
    pendingStoreId = null;
    renderHero(id);
    renderTriggerLabel(id);
    renderLists(id);
    renderConnectionMock(id);
    if (!opts || !opts.skipPersist) {
      persistStore(id);
    }
    buildOptionList();
    if (els.switchModal) {
      els.switchModal.hidden = true;
    }
    updateBoardPreview(id);
  }

  function cancelPendingSwitch() {
    pendingStoreId = null;
    if (els.switchModal) {
      els.switchModal.hidden = true;
    }
    renderTriggerLabel(committedStoreId);
  }

  function wireEvents() {
    if (els.trigger) {
      els.trigger.addEventListener('click', () => {
        const open = els.combobox && els.combobox.dataset.open === '1';
        setComboboxOpen(!open);
        if (!open) {
          buildOptionList();
        }
      });
    }
    document.addEventListener('click', (ev) => {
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
      els.switchConfirm.addEventListener('click', () => {
        if (pendingStoreId) {
          applyStore(pendingStoreId);
        }
      });
    }
    if (els.switchCancel) {
      els.switchCancel.addEventListener('click', cancelPendingSwitch);
    }
    if (els.switchModal) {
      els.switchModal.addEventListener('click', (ev) => {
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

  function init() {
    committedStoreId = readInitialStoreId();
    wireEvents();
    applyStore(committedStoreId);
    window.UniversalControllerMockup = {
      openStoreMenu: () => {
        buildOptionList();
        setComboboxOpen(true);
      },
      openCustomStoreInput: () => {
        buildOptionList();
        setComboboxOpen(true);
        showCustomInputPanel();
      },
      showCustomStoreInputWithError: () => {
        buildOptionList();
        setComboboxOpen(true);
        showCustomInputPanel();
        const input = document.getElementById('fld-custom-store-id');
        const err = document.getElementById('store-custom-error');
        if (input instanceof HTMLInputElement) {
          input.value = 'S02050';
          input.setAttribute('aria-invalid', 'true');
        }
        if (err) {
          err.hidden = false;
        }
      },
      promptSwitchTo: (storeId) => {
        onStoreOptionPick(storeId);
      },
      applyStoreDirect: (storeId) => {
        applyStore(storeId);
      },
      getCommittedStoreId: () => committedStoreId,
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();