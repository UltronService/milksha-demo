/**
 * Universal controller store selection: filtering, URL/localStorage bootstrap, switch dialog helpers.
 */
(function (root) {
  'use strict';

  const QMS = (root.QMS = root.QMS || {});
  QMS.Controller = QMS.Controller || {};

  const LAST_STORE_STORAGE_KEY = 'milksha:controller:universal-last-store';
  const MSG_STORE_UNIVERSAL_BLOCKED = '此店編無法使用通用控制端';
  /** Auth-only bootstrap for listStores (milksha-cloud devLogin whitelist); not a universal-blocked id. */
  const CLOUD_AUTH_BOOTSTRAP_STORE_ID = 'zz-qa-store-a';

  /** @type {ReadonlySet<string>} */
  const UNIVERSAL_BLOCKED_STORE_IDS = new Set(['s120030', 'a17', 'c030020']);

  const MANUAL_STORE_ID_RE = /^[a-z][0-9]{6}$/;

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
  function isUniversalBlockedStoreId(storeId) {
    return UNIVERSAL_BLOCKED_STORE_IDS.has(normalizeStoreId(storeId));
  }

  /**
   * @param {string} storeId
   * @returns {boolean}
   */
  function canOperateStore(storeId) {
    const id = normalizeStoreId(storeId);
    if (!id || isUniversalBlockedStoreId(id)) {
      return false;
    }
    return true;
  }

  /**
   * @param {string} storeId
   * @returns {boolean}
   */
  function isValidManualStoreId(storeId) {
    return MANUAL_STORE_ID_RE.test(String(storeId || '').trim());
  }

  /**
   * @param {{ storeId: string, name?: string, test?: boolean }} store
   * @returns {string}
   */
  function formatUniversalStoreOptionLabel(store) {
    const id = store.storeId;
    const base = store.test === true ? (store.name || id) + '（測試門市）' : id;
    return base;
  }

  /**
   * @param {string} storeId
   * @param {Set<string>|ReadonlySet<string>} enabledIds
   * @returns {boolean}
   */
  function shouldShowBoardOfflineBadge(storeId, enabledIds) {
    const id = normalizeStoreId(storeId);
    if (!id) {
      return false;
    }
    if (enabledIds && enabledIds.has(id)) {
      return false;
    }
    return isValidManualStoreId(id) || id.indexOf('zz-qa-') === 0;
  }

  /**
   * @param {string} storeId
   * @returns {string}
   */
  function storeIdForOutboundRequest(storeId) {
    return normalizeStoreId(storeId);
  }

  /**
   * @param {Array<{ storeId: string }>} enabledStores
   * @returns {string}
   */
  function defaultStoreFromList(enabledStores) {
    const rows = (enabledStores || []).filter(function (s) {
      return s && s.storeId && !isUniversalBlockedStoreId(s.storeId);
    });
    if (!rows.length) {
      return '';
    }
    rows.sort(function (a, b) {
      return String(a.storeId).localeCompare(String(b.storeId));
    });
    return rows[0].storeId;
  }

  /**
   * @param {{ urlStore?: string, savedStore?: string, enabledStores?: Array<{ storeId: string }> }} opts
   * @returns {string}
   */
  function isBlockedUrlStoreParam(urlStore) {
    const url = normalizeStoreId(urlStore);
    return Boolean(url && !canOperateStore(url));
  }

  /**
   * @param {{ outboundStoreId?: string, savedStore?: string, isValidStoreIdFormat?: (id: string) => boolean }} opts
   * @returns {string}
   */
  function resolveCloudAuthBootstrapStoreId(opts) {
    const isValidFormat =
      opts && typeof opts.isValidStoreIdFormat === 'function' ? opts.isValidStoreIdFormat : () => false;
    const outbound = normalizeStoreId(opts && opts.outboundStoreId);
    if (outbound && isValidFormat(outbound)) {
      return outbound;
    }
    const saved = normalizeStoreId(opts && opts.savedStore);
    if (saved && isValidFormat(saved) && canOperateStore(saved)) {
      return storeIdForOutboundRequest(saved);
    }
    if (
      canOperateStore(CLOUD_AUTH_BOOTSTRAP_STORE_ID) &&
      isValidFormat(CLOUD_AUTH_BOOTSTRAP_STORE_ID)
    ) {
      return CLOUD_AUTH_BOOTSTRAP_STORE_ID;
    }
    return '';
  }

  function resolveInitialUniversalStoreId(opts) {
    const url = normalizeStoreId(opts && opts.urlStore);
    if (url) {
      if (!canOperateStore(url)) {
        return '';
      }
      return url;
    }
    const saved = normalizeStoreId(opts && opts.savedStore);
    if (saved && canOperateStore(saved)) {
      return saved;
    }
    return defaultStoreFromList((opts && opts.enabledStores) || []);
  }

  /**
   * @param {Storage} storage
   * @param {string} storeId
   */
  function persistUniversalLastStore(storage, storeId) {
    const id = normalizeStoreId(storeId);
    if (!id || !canOperateStore(id)) {
      return;
    }
    try {
      storage.setItem(LAST_STORE_STORAGE_KEY, id);
    } catch (e) {
      /* ignore */
    }
  }

  /**
   * @param {Storage} storage
   * @returns {string}
   */
  function readUniversalLastStore(storage) {
    try {
      return normalizeStoreId(storage.getItem(LAST_STORE_STORAGE_KEY) || '');
    } catch (e) {
      return '';
    }
  }

  /**
   * @param {{ action: 'confirm'|'cancel', pendingId: string, committedId: string }} opts
   * @returns {string}
   */
  function applyStoreSwitchDecision(opts) {
    const action = opts && opts.action;
    const pending = normalizeStoreId(opts && opts.pendingId);
    const committed = normalizeStoreId(opts && opts.committedId);
    if (action === 'confirm' && pending && canOperateStore(pending)) {
      return pending;
    }
    return committed;
  }

  QMS.Controller.UniversalStorePicker = {
    LAST_STORE_STORAGE_KEY: LAST_STORE_STORAGE_KEY,
    MSG_STORE_UNIVERSAL_BLOCKED: MSG_STORE_UNIVERSAL_BLOCKED,
    UNIVERSAL_BLOCKED_STORE_IDS: UNIVERSAL_BLOCKED_STORE_IDS,
    normalizeStoreId: normalizeStoreId,
    isUniversalBlockedStoreId: isUniversalBlockedStoreId,
    canOperateStore: canOperateStore,
    isValidManualStoreId: isValidManualStoreId,
    formatUniversalStoreOptionLabel: formatUniversalStoreOptionLabel,
    shouldShowBoardOfflineBadge: shouldShowBoardOfflineBadge,
    storeIdForOutboundRequest: storeIdForOutboundRequest,
    isBlockedUrlStoreParam: isBlockedUrlStoreParam,
    resolveInitialUniversalStoreId: resolveInitialUniversalStoreId,
    applyStoreSwitchDecision: applyStoreSwitchDecision,
    persistUniversalLastStore: persistUniversalLastStore,
    readUniversalLastStore: readUniversalLastStore,
    defaultStoreFromList: defaultStoreFromList,
    CLOUD_AUTH_BOOTSTRAP_STORE_ID: CLOUD_AUTH_BOOTSTRAP_STORE_ID,
    resolveCloudAuthBootstrapStoreId: resolveCloudAuthBootstrapStoreId,
  };
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : global);