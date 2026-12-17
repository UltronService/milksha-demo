(function () {
  'use strict';

  const STORAGE_KEY = 'universal-controller-mock-last-store';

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
  };

  /** @type {string} */
  let committedStoreId = 's020500';
  /** @type {string | null} */
  let pendingStoreId = null;

  /**
   * @param {string} storeId
   * @returns {{ id: string; label: string; isTest?: boolean; online?: boolean } | undefined}
   */
  function findStore(storeId) {
    return STORES.find((s) => s.id === storeId);
  }

  /**
   * @returns {string}
   */
  function readInitialStoreId() {
    try {
      const params = new URLSearchParams(window.location.search);
      const fromUrl = params.get('store');
      if (fromUrl && findStore(fromUrl.trim())) {
        return fromUrl.trim();
      }
    } catch {
      /* ignore */
    }
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved && findStore(saved)) {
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
    const store = findStore(storeId);
    const online = Boolean(store && store.online);
    if (els.pill) {
      els.pill.setAttribute('data-mock-connected', online ? '1' : '0');
    }
    if (els.pillLabel) {
      els.pillLabel.textContent = online ? '試作示意 · 看板在線' : '試作示意 · 看板離線';
    }
    if (els.routeLine) {
      els.routeLine.textContent = '路由：試作（未連線）· 門市 ' + storeId;
    }
    if (els.onlineLine) {
      els.onlineLine.textContent = online
        ? '示意狀態：已選門市，看板心跳正常（假資料）。'
        : '示意狀態：已選門市，看板無心跳（假資料）。';
    }
  }

  /**
   * @param {string} storeId
   */
  function renderHero(storeId) {
    const store = findStore(storeId);
    if (!els.heroId) {
      return;
    }
    els.heroId.textContent = storeId;
    els.heroId.classList.toggle('is-test', Boolean(store && store.isTest));
  }

  /**
   * @param {string} storeId
   */
  function renderTriggerLabel(storeId) {
    const store = findStore(storeId);
    if (!els.trigger) {
      return;
    }
    const label = store ? (store.isTest ? store.label : store.id) : storeId;
    els.trigger.textContent = label;
  }

  function buildOptionList() {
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
  }

  function setComboboxOpen(open) {
    if (!els.combobox || !els.list || !els.trigger) {
      return;
    }
    els.combobox.dataset.open = open ? '1' : '0';
    els.list.hidden = !open;
    els.trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  /**
   * @param {string} nextId
   */
  function onStoreOptionPick(nextId) {
    setComboboxOpen(false);
    if (nextId === committedStoreId) {
      return;
    }
    pendingStoreId = nextId;
    if (els.switchFrom) {
      els.switchFrom.textContent = committedStoreId;
    }
    if (els.switchTo) {
      els.switchTo.textContent = nextId;
    }
    if (els.switchModal) {
      els.switchModal.hidden = false;
    }
  }

  function applyStore(storeId) {
    if (!findStore(storeId)) {
      return;
    }
    committedStoreId = storeId;
    pendingStoreId = null;
    renderHero(storeId);
    renderTriggerLabel(storeId);
    renderLists(storeId);
    renderConnectionMock(storeId);
    persistStore(storeId);
    buildOptionList();
    if (els.switchModal) {
      els.switchModal.hidden = true;
    }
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
      promptSwitchTo: (storeId) => {
        onStoreOptionPick(storeId);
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