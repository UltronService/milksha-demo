(function () {
  'use strict';

  const Validate = window.QMS.Receiver.Validate;
  const TodayBoard = window.QMS.Board.TodayBoard;
  const PosSign = window.QMS.Transport.MilkshaPosSign;

  const SOURCE_OPTIONS = [
    { key: 'store', label: '現場', preparing: 'From_Store_Preparing', ok: 'From_Store_OK' },
    { key: 'point', label: '迷點', preparing: 'From_milksha_point_Preparing', ok: 'From_milksha_point_OK' },
    { key: 'fp', label: '熊貓', preparing: 'From_FoodPanda_Preparing', ok: 'From_FoodPanda_OK' },
    { key: 'uber', label: 'Uber Eats', preparing: 'From_UberEat_Preparing', ok: 'From_UberEat_OK' },
    { key: 'udd', label: 'UDD', preparing: 'From_Udd_Preparing', ok: 'From_Udd_OK' },
  ];

  let transport = null;
  /** @type {Array<{ no: string, status: string, sourceKey: string, updatedAt: string }>} */
  let tickets = [];
  let logEntries = [];
  let logFilter = '';
  let connected = false;
  let lastBoardSeq = 0;
  let lastHeartbeatAt = '';
  let deviceOnline = false;
  let boardLinkHint = '';
  let pauseCloud = false;
  let pollTimer = null;
  let clockTimer = null;
  let commandInFlight = false;
  /** @type {ReturnType<typeof window.QMS.Controller.StoreSimulationHost.createStoreSimulationHost>|null} */
  let storeSimulationHost = null;
  let simulationTestNowMs = null;
  let simulationTestRng = null;

  const LOG_KEY = 'milksha:controller:logs';
  const CmdErrors = window.QMS.Transport.ControllerCommandErrors;

  window.__controllerTelemetry = {
    connected: false,
    lastBoardSeq: 0,
    pauseCloud: false,
    lastPosResponse: null,
    storeAccessBlocked: null,
    storeListFetchError: '',
    isCommandInFlight: function () {
      return commandInFlight;
    },
  };

  function loadLogs() {
    try {
      logEntries = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
    } catch (e) {
      logEntries = [];
    }
    renderLogs();
  }

  function pushLog(entry) {
    logEntries.unshift(Object.assign({ at: new Date().toISOString() }, entry));
    logEntries = logEntries.slice(0, 400);
    localStorage.setItem(LOG_KEY, JSON.stringify(logEntries));
    renderLogs();
  }

  function renderLogs() {
    const ul = document.getElementById('log-list');
    ul.innerHTML = '';
    const q = (logFilter || '').toLowerCase();
    logEntries
      .filter(function (e) {
        if (!q) return true;
        const text = (e.summary || '') + (e.kind || '');
        return text.toLowerCase().indexOf(q) !== -1;
      })
      .slice(0, 80)
      .forEach(function (e) {
        const li = document.createElement('li');
        const at = e.at ? TodayBoard.formatTaipeiDateTimeHuman(e.at) : '';
        li.textContent = (at || '') + ' · ' + (e.summary || JSON.stringify(e));
        ul.appendChild(li);
      });
  }

  const CloudSettings = window.QMS.Transport.CloudSettings;
  const ControllerSecrets = window.QMS.Transport.ControllerSecrets;
  const StoreList = window.QMS.Controller.StoreList;
  const ControllerView = window.QMS.Controller.View;

  function modeDisplayName(mode) {
    if (mode === 'cloud') {
      return '雲端模式';
    }
    if (mode === 'firestore') {
      return '本機模擬雲端';
    }
    return '本機連動';
  }

  function syncBundledApiKeyFromStorage() {
    const saved = CloudSettings.effective ? CloudSettings.effective(CloudSettings.load()) : CloudSettings.load();
    const apiKeyEl = document.getElementById('fld-cloud-apikey');
    const fromField = apiKeyEl ? apiKeyEl.value.trim() : '';
    const apiKey = fromField || (saved && saved.apiKey) || '';
    if (!apiKey || apiKey.indexOf('fake-api') >= 0) {
      return;
    }
    const base = window.MILKSHA_FIREBASE_CONFIG || {};
    window.MILKSHA_FIREBASE_CONFIG = Object.assign({}, base, {
      apiKey: apiKey,
      projectId: (saved && saved.projectId) || base.projectId || 'milksha-qms-dev',
      functionsBaseUrl:
        base.functionsBaseUrl || 'https://asia-east1-milksha-qms-dev.cloudfunctions.net/',
    });
  }

  function readCloudForm() {
    const saved = CloudSettings.load();
    const prefixEl = document.getElementById('fld-emulator-prefix');
    const prefixFromField = prefixEl ? prefixEl.value.trim() : '';
    const fromFields = {
      projectId: document.getElementById('fld-cloud-project').value.trim(),
      apiKey: document.getElementById('fld-cloud-apikey').value.trim(),
      region: document.getElementById('fld-cloud-region').value.trim() || 'asia-east1',
      useEmulator: document.getElementById('fld-use-emulator').checked,
      gateway: document.getElementById('fld-gateway').value.trim(),
      emulatorPrefix: prefixFromField || saved.emulatorPrefix || '',
    };
    return CloudSettings.effective ? CloudSettings.effective(fromFields) : fromFields;
  }

  function fillCloudForm(settings) {
    const s = settings || (CloudSettings.effective ? CloudSettings.effective() : CloudSettings.load());
    document.getElementById('fld-cloud-project').value = s.projectId || '';
    document.getElementById('fld-cloud-apikey').value = s.apiKey || '';
    document.getElementById('fld-cloud-region').value = s.region || 'asia-east1';
    document.getElementById('fld-use-emulator').checked = Boolean(s.useEmulator);
    document.getElementById('fld-gateway').value = s.gateway || '';
    const posEl = document.getElementById('fld-pos-sign-key');
    if (posEl && ControllerSecrets) {
      posEl.value = ControllerSecrets.loadPosSignSecret();
    }
  }

  function persistCloudForm() {
    CloudSettings.save(readCloudForm());
    if (ControllerSecrets) {
      ControllerSecrets.savePosSignSecret(document.getElementById('fld-pos-sign-key').value);
    }
  }

  function hideStoreNotAllowedBanner() {
    const el = document.getElementById('store-not-allowed-banner');
    if (!el) {
      return;
    }
    el.hidden = true;
    el.textContent = '';
  }

  function showStoreNotAllowedBanner(message) {
    const el = document.getElementById('store-not-allowed-banner');
    if (!el) {
      return;
    }
    el.textContent = message || (CmdErrors && CmdErrors.USER_MSG_STORE_NOT_ALLOWED) || '';
    el.hidden = !el.textContent;
  }

  function routeLabelForMode(mode) {
    if (mode === 'cloud') {
      return '雲端';
    }
    if (mode === 'firestore') {
      return '本機模擬雲端';
    }
    return '本機';
  }

  function syncTransportRoute() {
    const el = document.getElementById('transport-route');
    if (!el) {
      return;
    }
    const modeEl = document.getElementById('fld-mode');
    const mode = modeEl ? modeEl.value : 'local';
    const route = routeLabelForMode(mode);
    let boardState = '看板狀態未知';
    if (connected) {
      if (boardLinkHint) {
        boardState = boardLinkHint;
      } else if (deviceOnline) {
        boardState = '看板在線';
      } else {
        boardState = '看板離線';
      }
    } else {
      boardState = '尚未連線';
    }
    el.textContent = '路由：' + route + ' · ' + boardState;
    el.setAttribute('data-route', mode === 'cloud' ? 'cloud' : mode === 'firestore' ? 'firestore' : 'local');
    const boardOnlineAttr = connected && deviceOnline && !boardLinkHint ? '1' : '0';
    el.setAttribute('data-board-online', boardOnlineAttr);
    const onlineState = document.getElementById('online-state');
    if (onlineState) {
      onlineState.setAttribute('data-board-online', boardOnlineAttr);
    }
  }

  function syncUniversalStoreChromeVisibility() {
    const cloud = isCloudPickerMode();
    const combobox = document.getElementById('store-combobox');
    const pickerLabel = document.getElementById('store-picker-label');
    const hero = document.querySelector('.current-store-hero');
    const remember = document.getElementById('remember-line');
    const storeHint = document.querySelector('.store-top-hint');
    const preview = document.getElementById('board-preview-details');
    const layout = document.querySelector('.controller-page-layout');
    const sel = document.getElementById('fld-store');
    const sec = document.getElementById('sec-store-top');
    if (layout) {
      layout.classList.toggle('controller-layout-universal', cloud);
    }
    if (sec) {
      sec.classList.toggle('universal-store-card', cloud);
    }
    if (combobox) {
      combobox.hidden = !cloud;
    }
    if (pickerLabel) {
      pickerLabel.hidden = !cloud;
    }
    const legacyLabel = document.getElementById('legacy-store-select-label');
    if (legacyLabel) {
      legacyLabel.hidden = cloud;
    }
    if (hero) {
      hero.hidden = !cloud;
    }
    if (remember) {
      remember.hidden = !cloud;
    }
    if (storeHint) {
      storeHint.hidden = !cloud;
    }
    if (preview) {
      preview.hidden = !cloud;
    }
    if (sel instanceof HTMLSelectElement) {
      if (cloud) {
        sel.hidden = true;
        sel.setAttribute('aria-hidden', 'true');
        sel.tabIndex = -1;
      } else {
        sel.hidden = false;
        sel.removeAttribute('aria-hidden');
        sel.tabIndex = 0;
      }
    }
  }

  function syncCloudUi() {
    const mode = document.getElementById('fld-mode').value;
    const prompt = document.getElementById('cloud-config-prompt');
    const linkBlock = document.getElementById('board-link-block');
    const incomplete = !CloudSettings.isComplete(readCloudForm());
    if (prompt) {
      prompt.hidden = mode !== 'cloud' || !incomplete;
    }
    if (linkBlock) {
      linkBlock.hidden = mode !== 'cloud' || incomplete;
    }
    syncUniversalStoreChromeVisibility();
    syncLocalModeNotice();
    syncTransportRoute();
  }

  function siteBaseUrl() {
    const path = window.location.pathname.replace(/\/controller\/?.*$/, '/');
    return window.location.origin + path;
  }

  function drawQrCanvas(canvas, text) {
    if (!window.qrcode || !canvas) {
      return;
    }
    const qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const cell = Math.max(2, Math.floor(160 / n));
    canvas.width = n * cell;
    canvas.height = n * cell;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000000';
    for (let r = 0; r < n; r += 1) {
      for (let c = 0; c < n; c += 1) {
        if (qr.isDark(r, c)) {
          ctx.fillRect(c * cell, r * cell, cell, cell);
        }
      }
    }
  }

  function updateBoardLinks() {
    const device = document.getElementById('fld-device').value.trim() || 'stb-01';
    const store = storeId();
    let simple = siteBaseUrl() + '?store=' + encodeURIComponent(store) + '&mode=cloud';
    if (document.getElementById('fld-device').value.trim()) {
      simple += '&device=' + encodeURIComponent(device);
    }
    const setup = simple + '#cfg=' + CloudSettings.encodeCfgHash(readCloudForm());
    document.getElementById('fld-board-simple-url').value = simple;
    document.getElementById('fld-board-setup-url').value = setup;
    drawQrCanvas(document.getElementById('board-setup-qr'), setup);
  }

  function showUserBanner(text) {
    const el = document.getElementById('user-banner');
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.textContent = text;
    el.hidden = false;
  }

  function showPosClockWarning(res) {
    const SendTiming = window.QMS.Controller.SendTiming;
    const el = document.getElementById('pos-clock-warning');
    if (!SendTiming || !SendTiming.applyPosClockWarningToElement) {
      return;
    }
    SendTiming.applyPosClockWarningToElement(el, res);
  }

  const POS_SEND_BUTTON_IDS = new Set([
    'btn-send-numbers',
    'btn-add-ticket',
    'btn-one-ready',
    'btn-pickup-scan',
    'btn-send-board',
    'btn-clear-board',
    'btn-gen-normal',
    'btn-gen-peak',
    'btn-sim-stop',
    'btn-send-tammy',
    'btn-bad-sign',
    'btn-bad-store',
    'btn-bad-format',
    'btn-dup-list',
  ]);

  const PAUSE_CLOUD_EXEMPT_BUTTON_IDS = new Set([
    'btn-cable-pull',
    'btn-cable-restore',
    'btn-export-json',
    'btn-export-csv',
    'btn-clear-log',
    'btn-connect',
    'btn-gen-board-link',
  ]);

  function usesOutboundApi(buttonId) {
    if (PAUSE_CLOUD_EXEMPT_BUTTON_IDS.has(buttonId)) {
      return false;
    }
    if (buttonId === 'btn-refresh-logs') {
      return false;
    }
    const btn = document.getElementById(buttonId);
    if (!btn) {
      return false;
    }
    return btn.hasAttribute('data-requires-connect') || btn.getAttribute('data-dev-command') === '1';
  }

  function initActionBlockReasons() {
    document.querySelectorAll('main button[type="button"][id]').forEach(function (btn) {
      const next = btn.nextElementSibling;
      if (next && next.classList && next.classList.contains('action-block-reason')) {
        return;
      }
      const span = document.createElement('span');
      span.className = 'action-block-reason';
      span.hidden = true;
      span.setAttribute('data-testid', btn.id + '-block-reason');
      btn.insertAdjacentElement('afterend', span);
    });
  }

  function getActionBlockReason(btn) {
    if (!btn || !btn.id) {
      return '';
    }
    if (
      isUrlStoreParamBlocked() &&
      (btn.id === 'btn-connect' ||
        btn.hasAttribute('data-requires-connect') ||
        POS_SEND_BUTTON_IDS.has(btn.id))
    ) {
      const Universal = window.QMS.Controller.UniversalStorePicker;
      return Universal ? Universal.MSG_STORE_UNIVERSAL_BLOCKED : '此店編無法使用通用控制端';
    }
    if (storeAccessBlocked && storeAccessBlocked.message) {
      if (btn.hasAttribute('data-requires-connect') || POS_SEND_BUTTON_IDS.has(btn.id)) {
        return storeAccessBlocked.message;
      }
    }
    if (
      isCloudPickerMode() &&
      !storeId() &&
      (btn.hasAttribute('data-requires-connect') || POS_SEND_BUTTON_IDS.has(btn.id))
    ) {
      return '請先選擇門市';
    }
    const id = btn.id;
    if (id === 'btn-connect' && connectInFlight) {
      return '連線中…';
    }
    if (btn.hasAttribute('data-requires-connect') && !connected) {
      if (connectInFlight || autoConnectPending) {
        return '連線中…';
      }
      return '請先按連線';
    }
    if (btn.hasAttribute('data-requires-connect') && connected && !boardReadyForOutboundSend()) {
      if (connectInFlight || autoConnectPending) {
        return '連線中…';
      }
      if (boardLinkHint) {
        return boardLinkHint;
      }
      return '等待看板連線…';
    }
    if (commandInFlight && btn.getAttribute('data-dev-command') === '1') {
      return '指令送出中…';
    }
    if (posInFlight && POS_SEND_BUTTON_IDS.has(id)) {
      return '上一筆叫號仍在送出中';
    }
    if (pauseCloud && usesOutboundApi(id)) {
      return '拔線測試中，API 已暫停';
    }
    return '';
  }

  function syncActionButtonStates() {
    document.querySelectorAll('main button[type="button"][id]').forEach(function (btn) {
      const reason = getActionBlockReason(btn);
      const next = btn.nextElementSibling;
      const reasonEl = next && next.classList && next.classList.contains('action-block-reason') ? next : null;
      const shouldDisable =
        Boolean(reason) &&
        (btn.hasAttribute('data-requires-connect') ||
          btn.getAttribute('data-dev-command') === '1' ||
          btn.id === 'btn-connect');
      if (shouldDisable) {
        btn.disabled = true;
        btn.setAttribute('aria-disabled', 'true');
        if (reasonEl) {
          reasonEl.textContent = reason;
          reasonEl.hidden = false;
        }
      } else {
        btn.disabled = false;
        btn.removeAttribute('aria-disabled');
        if (reasonEl) {
          reasonEl.textContent = '';
          reasonEl.hidden = true;
        }
      }
    });
  }

  function setCommandButtonsDisabled(disabled) {
    void disabled;
    syncActionButtonStates();
  }

  function hideCommandErrorAlert() {
    const box = document.getElementById('command-error-alert');
    if (!box) {
      return;
    }
    box.hidden = true;
    const msg = document.querySelector('[data-testid="command-error-message"]');
    const detail = document.querySelector('[data-testid="command-error-detail"]');
    if (msg) {
      msg.textContent = '';
    }
    if (detail) {
      detail.textContent = '';
    }
  }

  function showCommandErrorAlert(opts) {
    const box = document.getElementById('command-error-alert');
    const msgEl = document.querySelector('[data-testid="command-error-message"]');
    const detailEl = document.querySelector('[data-testid="command-error-detail"]');
    if (!box || !msgEl || !detailEl) {
      return;
    }
    msgEl.textContent = opts.userMessage || '';
    const status = opts.status ? Number(opts.status) : 0;
    if (CmdErrors && CmdErrors.formatErrorDetailText) {
      detailEl.textContent = CmdErrors.formatErrorDetailText(status, opts.response);
    } else {
      detailEl.textContent = JSON.stringify({ httpStatus: status, response: opts.response || {} }, null, 2);
    }
    box.hidden = false;
  }

  function setStoreAccessBlockedFromErr(err) {
    if (!StoreList) {
      return false;
    }
    const accessMsg = StoreList.resolveStoreAccessUserMessage(err);
    if (!accessMsg) {
      storeAccessBlocked = null;
      return false;
    }
    const code = StoreList.resolveErrorCodeFromErr(err);
    storeAccessBlocked = { code: code || 'blocked', message: accessMsg };
    return true;
  }

  function clearStoreAccessBlocked() {
    storeAccessBlocked = null;
  }

  function isUrlStoreParamBlocked() {
    const Universal = window.QMS.Controller.UniversalStorePicker;
    if (!Universal || !isCloudPickerMode()) {
      return false;
    }
    return Universal.isBlockedUrlStoreParam
      ? Universal.isBlockedUrlStoreParam(urlStoreParam())
      : false;
  }

  function validateBlockedUrlStoreParam() {
    const Universal = window.QMS.Controller.UniversalStorePicker;
    if (!Universal || !isCloudPickerMode()) {
      return false;
    }
    const fromUrl = String(urlStoreParam() || '').trim().toLowerCase();
    if (!fromUrl || Universal.canOperateStore(fromUrl)) {
      return false;
    }
    storeAccessBlocked = {
      code: 'store_not_allowed',
      message: Universal.MSG_STORE_UNIVERSAL_BLOCKED,
    };
    hideCommandErrorAlert();
    showStoreNotAllowedBanner(Universal.MSG_STORE_UNIVERSAL_BLOCKED);
    syncUniversalUrlStoreMenuLock();
    return true;
  }

  let suppressUniversalStoreHostNotify = false;

  function isCloudPendingStorePickBlock() {
    return (
      isCloudPickerMode() &&
      storeAccessBlocked &&
      storeAccessBlocked.code === 'store_id_missing' &&
      !outboundStoreId()
    );
  }

  function syncUniversalUrlStoreMenuLock() {
    if (universalStoreHost && typeof universalStoreHost.syncUrlStoreMenuLock === 'function') {
      universalStoreHost.syncUrlStoreMenuLock();
    }
  }

  function ensureUrlStoreBlockedState() {
    const Universal = window.QMS.Controller.UniversalStorePicker;
    if (!Universal || !isUrlStoreParamBlocked()) {
      return;
    }
    storeAccessBlocked = {
      code: 'url_store_blocked',
      message: Universal.MSG_STORE_UNIVERSAL_BLOCKED,
    };
    hideCommandErrorAlert();
    showStoreNotAllowedBanner(Universal.MSG_STORE_UNIVERSAL_BLOCKED);
    syncUniversalUrlStoreMenuLock();
  }

  function validateCurrentStoreFormatOrBlock() {
    if (isUrlStoreParamBlocked()) {
      ensureUrlStoreBlockedState();
      return false;
    }
    const Universal = window.QMS.Controller.UniversalStorePicker;
    const sidForUniversal = storeId();
    if (Universal && isCloudPickerMode() && sidForUniversal && !Universal.canOperateStore(sidForUniversal)) {
      storeAccessBlocked = {
        code: 'store_not_allowed',
        message: Universal.MSG_STORE_UNIVERSAL_BLOCKED,
      };
      hideCommandErrorAlert();
      showStoreNotAllowedBanner(Universal.MSG_STORE_UNIVERSAL_BLOCKED);
      return false;
    }
    if (!StoreList) {
      return true;
    }
    const sid = storeId();
    if (!sid) {
      if (isCloudPickerMode()) {
        if (isUrlStoreParamBlocked()) {
          ensureUrlStoreBlockedState();
          return false;
        }
        storeAccessBlocked = { code: 'store_id_missing', message: '請先選擇門市' };
        hideCommandErrorAlert();
        showStoreNotAllowedBanner('請先選擇門市');
        return false;
      }
      return true;
    }
    if (!StoreList.isValidStoreIdFormat(sid)) {
      storeAccessBlocked = { code: 'store_id_invalid', message: StoreList.MSG_STORE_ID_INVALID };
      hideCommandErrorAlert();
      showStoreNotAllowedBanner(StoreList.MSG_STORE_ID_INVALID);
      return false;
    }
    return true;
  }

  function presentConnectError(err) {
    const status = err && err.status ? Number(err.status) : 0;
    const response = err && err.response ? err.response : null;
    const code =
      CmdErrors && CmdErrors.resolveErrorCode ? CmdErrors.resolveErrorCode(err, {}) : '';
    if (setStoreAccessBlockedFromErr(err)) {
      hideCommandErrorAlert();
      showStoreNotAllowedBanner(storeAccessBlocked.message);
      syncActionButtonStates();
      pushLog({ summary: '連線失敗 · ' + storeAccessBlocked.message });
      return;
    }
    const userMessage =
      CmdErrors && CmdErrors.connectUserMessage
        ? CmdErrors.connectUserMessage(err)
        : err && err.message
          ? String(err.message)
          : '雲端暫時出錯。請稍後再連線。';
    if (code === 'store_not_allowed') {
      hideCommandErrorAlert();
      showStoreNotAllowedBanner(userMessage);
    } else {
      hideStoreNotAllowedBanner();
      showCommandErrorAlert({ userMessage: userMessage, status: status, response: response });
    }
    pushLog({ summary: '連線失敗 · ' + userMessage });
  }

  function presentDevCommandError(err, validationCode) {
    const status = err && err.status ? Number(err.status) : 0;
    const response = err && err.response ? err.response : null;
    const userMessage =
      CmdErrors && CmdErrors.devCommandUserMessage
        ? CmdErrors.devCommandUserMessage(err, { validationCode: validationCode })
        : err && err.message
          ? String(err.message)
          : '指令送出失敗';
    showCommandErrorAlert({ userMessage: userMessage, status: status, response: response });
    pushLog({ summary: '指令失敗 · ' + userMessage, kind: 'command' });
  }

  function boardReadyForOutboundSend() {
    const modeEl = document.getElementById('fld-mode');
    const mode = modeEl ? modeEl.value : 'local';
    if (mode === 'local') {
      return true;
    }
    if (mode === 'cloud' || mode === 'firestore') {
      return connected && deviceOnline && !boardLinkHint;
    }
    return connected;
  }

  function requireConnect() {
    if (isUrlStoreParamBlocked()) {
      const Universal = window.QMS.Controller.UniversalStorePicker;
      showUserBanner(Universal ? Universal.MSG_STORE_UNIVERSAL_BLOCKED : '此店編無法使用通用控制端');
      syncActionButtonStates();
      return false;
    }
    if (isCloudPickerMode() && !storeId()) {
      showUserBanner('請先選擇門市');
      syncActionButtonStates();
      return false;
    }
    if (!connected) {
      showUserBanner('請先按連線');
      return false;
    }
    if (!boardReadyForOutboundSend()) {
      showUserBanner(boardLinkHint || '請先打開看板並等待連線');
      return false;
    }
    showUserBanner('');
    return true;
  }

  function setConnectedState(isOn, mode) {
    connected = isOn;
    const el = document.getElementById('online-state');
    el.setAttribute('data-connected', isOn ? '1' : '0');
    if (isOn) {
      const boardStateLabel = boardLinkHint
        ? boardLinkHint
        : deviceOnline
          ? '在線'
          : '離線/未知';
      el.textContent =
        '已連線（' +
        modeDisplayName(mode) +
        '）· 看板 ' +
        boardStateLabel +
        (lastHeartbeatAt && !boardLinkHint ? ' · 最後心跳 ' + lastHeartbeatAt : '');
      showUserBanner('');
    } else {
      el.textContent = '尚未連線';
    }
    window.__controllerTelemetry.connected = isOn;
    syncConnectionPill();
    syncActionButtonStates();
    syncTransportRoute();
  }

  const CONTROLLER_DEVICE_STUB_APP_VERSION = 'controller-local-stub';

  function isRealBoardBoxDevice(data) {
    if (!data || !data.lastSeen) {
      return false;
    }
    if (data.controllerDeviceStub === true) {
      return false;
    }
    if (data.appVersion === CONTROLLER_DEVICE_STUB_APP_VERSION) {
      return false;
    }
    return Boolean(data.online);
  }

  async function ensureLocalPocDeviceStub() {
    const mode = document.getElementById('fld-mode').value;
    if (mode !== 'local' || !transport || !transport.cloudApi || !transport.cloudApi.boxHeartbeat) {
      return;
    }
    const deviceId = document.getElementById('fld-device').value.trim() || 'stb-01';
    const Coord = window.QMS.Transport.LocalPocCoord;
    if (Coord) {
      const foreign = Coord.findForeignRecentHeartbeat(
        window.localStorage,
        storeId(),
        heartbeatTimeoutMs(),
      );
      if (foreign) {
        return;
      }
    }
    try {
      const existing = await transport.readDevice(deviceId);
      if (existing && existing.data) {
        return;
      }
    } catch (e) {
      /* fall through to create stub */
    }
    await transport.cloudApi.boxHeartbeat({
      storeId: storeId(),
      deviceId: deviceId,
      appVersion: CONTROLLER_DEVICE_STUB_APP_VERSION,
      boardSeq: lastBoardSeq || 0,
      pendingUploads: 0,
      simulatedOffline: false,
    });
    pushLog({ summary: '本機連動：已建立看板裝置紀錄（' + deviceId + '）' });
  }

  function heartbeatTimeoutMs() {
    const sec = Number(document.getElementById('fld-heartbeat-timeout').value) || 120;
    const base = Math.max(5, sec) * 1000;
    const modeEl = document.getElementById('fld-mode');
    if (modeEl && modeEl.value === 'local') {
      const localStale =
        window.QMS.Transport && window.QMS.Transport.LOCAL_DEVICE_STALE_MS
          ? window.QMS.Transport.LOCAL_DEVICE_STALE_MS
          : 300000;
      return Math.max(base, localStale);
    }
    return base;
  }

  function formatTaipeiNow() {
    return TodayBoard.formatTaipeiDateTimeHuman(new Date());
  }

  function formatHeartbeatDisplay(iso) {
    return TodayBoard.formatTaipeiDateTimeHuman(iso);
  }

  function tickClock() {
    document.getElementById('status-taipei-time').textContent = formatTaipeiNow();
    document.getElementById('status-board-seq').textContent = String(lastBoardSeq);
    document.getElementById('status-heartbeat-at').textContent = lastHeartbeatAt || '—';
  }

  const CloudTicketReadback = window.QMS.Controller.CloudTicketReadback;

  function ticketSourceKey(t) {
    return CloudTicketReadback.ticketSourceKeyFromCloudTicket(t, Validate.parseSourceType);
  }

  function usedOrderNumbers() {
    const set = new Set();
    tickets.forEach(function (t) {
      set.add(String(t.no));
    });
    return set;
  }

  function allocateOrderNumber() {
    let n = Number(document.getElementById('fld-no').value);
    if (!Number.isFinite(n)) {
      n = 2001;
    }
    const used = usedOrderNumbers();
    while (used.has(String(n))) {
      n += 1;
    }
    return String(n);
  }

  function bumpNumberFieldAfterSend(sentNo) {
    let next = Number(sentNo);
    if (!Number.isFinite(next)) {
      next = Number(document.getElementById('fld-no').value) || 2000;
    }
    next += 1;
    const used = usedOrderNumbers();
    while (used.has(String(next))) {
      next += 1;
    }
    const nextStr = String(next);
    document.getElementById('fld-no').value = nextStr;
  }

  function readQuickSendStatus() {
    const sel = document.getElementById('fld-quick-status');
    if (sel && (sel.value === 'preparing' || sel.value === 'ready')) {
      return sel.value;
    }
    const legacy = document.getElementById('fld-status');
    if (legacy && (legacy.value === 'preparing' || legacy.value === 'ready')) {
      return legacy.value;
    }
    return 'ready';
  }

  function readQuickSendSourceKey() {
    const sel = document.getElementById('fld-quick-source');
    if (sel && sel.value) {
      return sel.value;
    }
    return SendNumberModule.DEFAULT_SOURCE_KEY;
  }

  function readQuickSendRawNumber() {
    const quickEl = document.getElementById('fld-quick-no');
    if (quickEl && quickEl.value.trim()) {
      return quickEl.value.trim();
    }
    return document.getElementById('fld-no').value.trim();
  }

  function setQuickSendValidationError(message) {
    const el = document.getElementById('quick-send-error');
    if (!el) {
      return;
    }
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.textContent = message;
    el.hidden = false;
    hideQuickSendSuccess();
  }

  function hideQuickSendSuccess() {
    const box = document.getElementById('quick-send-success');
    if (box) {
      box.hidden = true;
    }
    const line = document.querySelector('[data-testid="quick-send-success-line"]');
    if (line) {
      line.textContent = '';
    }
  }

  function showQuickSendSuccess(ticket) {
    if (!ControllerView || !ControllerView.shouldShowQuickSendSuccess({ isSuccess: true })) {
      return;
    }
    const sourceKey = ticket.sourceKey || readQuickSendSourceKey();
    const def = sourceDef(sourceKey);
    const statusLabel = ticket.status === 'ready' ? '請取餐' : '準備中';
    const lineText = ControllerView.formatQuickSendSuccessLine({
      no: ticket.no,
      sourceLabel: def.label,
      statusLabel: statusLabel,
    });
    const line = document.querySelector('[data-testid="quick-send-success-line"]');
    const box = document.getElementById('quick-send-success');
    if (line) {
      line.textContent = lineText;
    }
    if (box) {
      box.hidden = false;
    }
    setQuickSendValidationError('');
  }

  function syncConnectionPill() {
    const pill = document.getElementById('connection-status-pill');
    const labelEl = document.getElementById('connection-status-pill-label');
    if (!pill || !labelEl || !ControllerView) {
      return;
    }
    pill.setAttribute('data-connected', connected ? '1' : '0');
    labelEl.textContent = ControllerView.formatConnectionPillLabel({
      connected: connected,
      boardOnline: deviceOnline,
      boardHint: boardLinkHint || '',
    });
  }

  function openClearBoardModal() {
    const modal = document.getElementById('clear-board-modal');
    const storeEl = document.getElementById('clear-board-modal-store');
    if (storeEl) {
      storeEl.textContent = storeId();
    }
    if (modal) {
      modal.hidden = false;
    }
  }

  function closeClearBoardModal() {
    const modal = document.getElementById('clear-board-modal');
    if (modal) {
      modal.hidden = true;
    }
  }

  function runClearBoardConfirmed() {
    closeClearBoardModal();
    if (!requireConnect()) {
      return;
    }
    sendCommand('clear_now', {})
      .then(function () {
        tickets = [];
        hideQuickSendSuccess();
        showUserBanner('看板已清空');
        pushLog({ summary: '清空看板 · clear_now', kind: 'command' });
        return refreshBoardLists();
      })
      .catch(function (e) {
        showUserBanner((e && e.message) || '清空看板失敗');
      });
  }

  function requestClearBoardWithConfirm() {
    if (!requireConnect()) {
      return;
    }
    openClearBoardModal();
  }

  const SendNumberModule = window.QMS.Controller.SendNumber;

  function buildConfig(mode) {
    const m = mode || document.getElementById('fld-mode').value;
    persistCloudForm();
    const params = new URLSearchParams(window.location.search);
    const form = readCloudForm();
    if (form.gateway) {
      params.set('gateway', form.gateway);
    }
    if (form.apiKey) {
      params.set('key', form.apiKey);
    }
    if (form.projectId) {
      params.set('project', form.projectId);
    }
    const base = window.MILKSHA_FIREBASE_CONFIG || {};
    let posSecret = ControllerSecrets ? ControllerSecrets.loadPosSignSecret() : '';
    const modeEl = document.getElementById('fld-mode');
    const modeVal = mode || (modeEl ? modeEl.value : 'local');
    if (!posSecret && modeVal === 'local') {
      posSecret = 'local-poc-unsigned';
    }
    const resolved = window.QMS.Transport.resolveConfigForMode(m, params, base);
    const cfg = resolved || window.QMS.Transport.resolveFirebaseConfig(params, base);
    return Object.assign({}, cfg, { posSignSecret: posSecret });
  }

  function storeId() {
    const el = document.getElementById('fld-store');
    const raw = el && el.value.trim() ? el.value.trim() : '';
    if (isCloudPickerMode()) {
      if (universalStoreHost && universalStoreHost.isActive()) {
        const committed = universalStoreHost.getCommittedStoreId();
        return committed || raw;
      }
      const Universal = window.QMS.Controller.UniversalStorePicker;
      if (raw) {
        return raw;
      }
      return Universal && Universal.defaultStoreFromList
        ? Universal.defaultStoreFromList(cloudStoreRows)
        : '';
    }
    const fallback = (Validate && Validate.DEFAULT_HOME_BOARD_STORE_ID) || 'c030020';
    return raw || fallback;
  }

  function outboundStoreId() {
    const Universal = window.QMS.Controller.UniversalStorePicker;
    const sid = storeId();
    if (Universal && Universal.storeIdForOutboundRequest) {
      return Universal.storeIdForOutboundRequest(sid);
    }
    return sid;
  }

  /** Auth-only bootstrap (listStores); rebinds to UI store after picker resolves. milksha-cloud devLogin whitelist. */
  const CLOUD_AUTH_BOOTSTRAP_STORE_ID = 'zz-qa-store-a';

  function cloudAuthBootstrapStoreId() {
    const outbound = outboundStoreId();
    if (outbound && StoreList && StoreList.isValidStoreIdFormat(outbound)) {
      return outbound;
    }
    const Universal = window.QMS.Controller.UniversalStorePicker;
    let saved = '';
    try {
      saved =
        Universal && Universal.readUniversalLastStore
          ? Universal.readUniversalLastStore(window.localStorage)
          : '';
    } catch (e) {
      saved = '';
    }
    if (saved && StoreList && StoreList.isValidStoreIdFormat(saved) && Universal.canOperateStore(saved)) {
      return Universal.storeIdForOutboundRequest(saved);
    }
    if (
      Universal &&
      Universal.canOperateStore(CLOUD_AUTH_BOOTSTRAP_STORE_ID) &&
      StoreList &&
      StoreList.isValidStoreIdFormat(CLOUD_AUTH_BOOTSTRAP_STORE_ID)
    ) {
      return CLOUD_AUTH_BOOTSTRAP_STORE_ID;
    }
    return '';
  }

  function transportStoreIdForCloudAuth() {
    if (!isCloudPickerMode()) {
      return outboundStoreId();
    }
    return cloudAuthBootstrapStoreId();
  }

  function publishLocalPocTargetFromForm() {
    const modeEl = document.getElementById('fld-mode');
    if (!modeEl || modeEl.value !== 'local') {
      return;
    }
    const Coord = window.QMS.Transport.LocalPocCoord;
    if (!Coord) {
      return;
    }
    const devEl = document.getElementById('fld-device');
    const deviceId = devEl && devEl.value.trim() ? devEl.value.trim() : 'stb-01';
    try {
      Coord.publishLocalPocTarget(window.localStorage, {
        storeId: storeId(),
        deviceId: deviceId,
        build: readLoadedBuildTag(),
      });
    } catch (e) {
      /* ignore */
    }
  }

  function readLoadedBuildTag() {
    const scripts = document.getElementsByTagName('script');
    for (let i = 0; i < scripts.length; i += 1) {
      const src = scripts[i].src || '';
      const match = src.match(/controller-app\.js\?v=([^&]+)/);
      if (match) {
        return match[1];
      }
    }
    return '';
  }

  function hasRecentDeviceHeartbeat(storeIdValue, deviceIdValue) {
    try {
      const key = 'milksha:local:device:' + storeIdValue + ':' + deviceIdValue;
      const raw = window.localStorage.getItem(key);
      if (!raw) {
        return false;
      }
      const data = JSON.parse(raw);
      if (!isRealBoardBoxDevice(data)) {
        return false;
      }
      return Date.now() - Date.parse(data.lastSeen) < heartbeatTimeoutMs();
    } catch (e) {
      return false;
    }
  }

  function refreshBoardLinkHint(mode) {
    boardLinkHint = '';
    if (mode !== 'local') {
      return;
    }
    const Coord = window.QMS.Transport.LocalPocCoord;
    if (!Coord) {
      return;
    }
    const deviceId = document.getElementById('fld-device').value.trim() || 'stb-01';
    if (hasRecentDeviceHeartbeat(storeId(), deviceId)) {
      return;
    }
    try {
      const foreign = Coord.findForeignRecentHeartbeat(
        window.localStorage,
        storeId(),
        heartbeatTimeoutMs(),
      );
      if (foreign) {
        boardLinkHint = '看板頁面是舊版或店號不同，請重新整理看板分頁';
      }
    } catch (e) {
      /* ignore */
    }
  }

  function pinCloudDeviceDefaults() {
    const modeEl = document.getElementById('fld-mode');
    if (!modeEl || modeEl.value !== 'cloud') {
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const devEl = document.getElementById('fld-device');
    const deviceFromUrl = params.get('device');
    if (devEl && deviceFromUrl && deviceFromUrl.trim()) {
      devEl.value = deviceFromUrl.trim();
    } else if (devEl && !params.get('device')) {
      devEl.value = 'stb-01';
    }
    try {
      const legacy = localStorage.getItem('milksha:deviceId');
      if (legacy && legacy !== 'stb-01' && !params.get('device')) {
        localStorage.setItem('milksha:deviceId', 'stb-01');
      }
    } catch (e) {
      /* ignore */
    }
  }

  function pinLocalPocTargets() {
    const modeEl = document.getElementById('fld-mode');
    if (!modeEl || modeEl.value !== 'local') {
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const storeSel = document.getElementById('fld-store');
    if (storeSel && !params.get('store')) {
      storeSel.value = Validate.DEFAULT_HOME_BOARD_STORE_ID || 'c030020';
    }
    const devEl = document.getElementById('fld-device');
    if (devEl && !params.get('device')) {
      devEl.value = 'stb-01';
      try {
        localStorage.setItem('milksha:deviceId', 'stb-01');
      } catch (e) {
        /* ignore */
      }
    }
    publishLocalPocTargetFromForm();
  }

  function store() {
    return Validate.findStore(storeId());
  }

  function sourceDef(key) {
    for (let i = 0; i < SOURCE_OPTIONS.length; i += 1) {
      if (SOURCE_OPTIONS[i].key === key) return SOURCE_OPTIONS[i];
    }
    return SOURCE_OPTIONS[0];
  }

  function ticketsToNc(list) {
    const out = [];
    (list || tickets).forEach(function (t) {
      const def = sourceDef(t.sourceKey || 'store');
      const st = t.status === 'ready' ? def.ok : def.preparing;
      out.push({ source_type: st, number: t.no });
    });
    return out;
  }

  function wrapRequest(numberContent) {
    const s = store();
    const SendTiming = window.QMS.Controller.SendTiming;
    const sentAtMs = SendTiming ? SendTiming.readSendTimestampMs() : Date.now();
    if (SendTiming && SendTiming.buildPosReceiverDraft) {
      return SendTiming.buildPosReceiverDraft({
        merchant_id: s.merchant_id,
        account: s.account,
        target: Validate.milkshaTargetForAccount(s.account),
        numberContent: numberContent,
        sentAtMs: sentAtMs,
      });
    }
    return {
      isEncrypt: false,
      serviceSpecialData_Json: {
        target: Validate.milkshaTargetForAccount(s.account),
        data: { number_content: numberContent, newsTicker_content: [], newsTickerSpeed: 0 },
      },
      merchant_id: s.merchant_id,
      account: s.account,
      sentAtMs: sentAtMs,
    };
  }

  function formatPosUserMessage(res) {
    const info = res && res.information ? String(res.information) : '';
    if (res && res.boxOnline === false) {
      return '請先打開看板';
    }
    if (info.indexOf('入口 A 未啟用') >= 0) {
      return '雲端的入口 A 沒開，請找後端開啟';
    }
    if (info.indexOf('找不到機台') >= 0 || info.indexOf('目標叫號機尚未連線') >= 0) {
      return '請先打開看板';
    }
    return info;
  }

  async function cloudCall(fn) {
    if (pauseCloud) {
      pushLog({ summary: '拔線測試：API 暫停', kind: 'network' });
      const err = new Error('cable_pull_pause');
      throw err;
    }
    return fn();
  }

  function transportUsesDevCommandNumbers() {
    const mode = document.getElementById('fld-mode').value;
    return mode === 'cloud' || mode === 'firestore';
  }

  function ticketsToPushParams() {
    const PushParams = window.QMS.Transport && window.QMS.Transport.PushNumbersParams;
    if (PushParams && PushParams.ticketsToPushNumbersParams) {
      return PushParams.ticketsToPushNumbersParams(tickets, sourceDef);
    }
    const ready = [];
    const preparing = [];
    tickets.forEach(function (t) {
      if (t.status === 'ready') {
        ready.push(String(t.no));
      } else {
        preparing.push(String(t.no));
      }
    });
    return { ready: ready, preparing: preparing };
  }

  async function pushNumbersViaDevCommand() {
    if (posInFlight) {
      showUserBanner('上一筆叫號仍在送出中');
      syncActionButtonStates();
      return { isSuccess: false, information: '上一筆叫號仍在送出中' };
    }
    posInFlight = true;
    setPosButtonsDisabled(true);
    persistCloudForm();
    const DevCmd = window.QMS.Transport.DevCommandValidation;
    const SendTiming = window.QMS.Controller.SendTiming;
    const sentAtMs = SendTiming ? SendTiming.readSendTimestampMs() : Date.now();
    const deviceId = document.getElementById('fld-device').value.trim() || 'stb-01';
    const built = DevCmd
      ? DevCmd.buildDevCommandRequest({
          storeId: outboundStoreId(),
          deviceId: deviceId,
          type: 'push_numbers',
          params: ticketsToPushParams(),
          sentAtMs: sentAtMs,
        })
      : {
          ok: true,
          body: {
            storeId: outboundStoreId(),
            deviceId: deviceId,
            type: 'push_numbers',
            params: ticketsToPushParams(),
            sentAtMs: sentAtMs,
          },
        };
    if (!built.ok) {
      presentDevCommandError(
        {
          status: 400,
          response: { code: built.code, message: built.message },
        },
        built.code,
      );
      posInFlight = false;
      setPosButtonsDisabled(false);
      return { isSuccess: false, information: built.message };
    }
    try {
      const res = await cloudCall(function () {
        return transport.cloudApi.devCommand(built.body);
      });
      const boardSeq = res && typeof res.boardSeq === 'number' ? res.boardSeq : null;
      if (boardSeq != null) {
        lastBoardSeq = boardSeq;
        window.__controllerTelemetry.lastBoardSeq = lastBoardSeq;
      }
      pushLog({
        kind: 'devCommand',
        summary:
          'push_numbers commandId=' +
          (res && res.commandId ? res.commandId : '') +
          (boardSeq != null ? ' seq=' + boardSeq : ''),
        response: res,
      });
      showPosClockWarning(res);
      showUserBanner('');
      const BoardRefresh = window.QMS.Transport.BoardRefreshAfterCommand;
      try {
        if (BoardRefresh && BoardRefresh.refreshBoardIgnoringSupersededAbort) {
          await BoardRefresh.refreshBoardIgnoringSupersededAbort(refreshBoardLists);
        } else {
          await refreshBoardLists();
        }
      } catch (refreshErr) {
        pushLog({
          summary:
            'push_numbers 後同步看板略過 · ' +
            (refreshErr && refreshErr.message ? String(refreshErr.message) : 'unknown'),
        });
      }
      return {
        isSuccess: true,
        information: '資料顯示成功',
        seq: boardSeq,
        commandId: res && res.commandId,
      };
    } catch (e) {
      if (CmdErrors && CmdErrors.isStaleListConflict && CmdErrors.isStaleListConflict(e)) {
        hideCommandErrorAlert();
        showUserBanner('');
        const BoardRefreshStale = window.QMS.Transport.BoardRefreshAfterCommand;
        try {
          if (BoardRefreshStale && BoardRefreshStale.refreshBoardIgnoringSupersededAbort) {
            await BoardRefreshStale.refreshBoardIgnoringSupersededAbort(refreshBoardLists);
          } else {
            await refreshBoardLists();
          }
        } catch (refreshErr) {
          pushLog({
            summary:
              'push_numbers stale_list 後同步看板略過 · ' +
              (refreshErr && refreshErr.message ? String(refreshErr.message) : 'unknown'),
          });
        }
        pushLog({ kind: 'devCommand', summary: 'push_numbers stale_list · 已同步雲端列表', response: e.response });
        return { isSuccess: true, information: '已同步雲端列表', staleList: true };
      }
      const userMessage =
        CmdErrors && CmdErrors.devCommandUserMessage
          ? CmdErrors.devCommandUserMessage(e, {})
          : e && e.message
            ? String(e.message)
            : '叫號送出失敗';
      showUserBanner(userMessage);
      pushLog({ kind: 'devCommand', summary: 'push_numbers 失敗 · ' + userMessage, response: e.response });
      if (e && e.message === 'cable_pull_pause') {
        showUserBanner('拔線測試中，API 已暫停');
      }
      throw e;
    } finally {
      posInFlight = false;
      setPosButtonsDisabled(false);
    }
  }

  async function posSend(numberContent, wrongSign, wrongStore) {
    if (transportUsesDevCommandNumbers()) {
      if (wrongSign || wrongStore) {
        showUserBanner('此測試僅適用本機 POS 路徑');
        return { isSuccess: false, information: '僅本機模式' };
      }
      return pushNumbersViaDevCommand();
    }
    if (posInFlight) {
      showUserBanner('上一筆叫號仍在送出中');
      syncActionButtonStates();
      return { isSuccess: false, information: '上一筆叫號仍在送出中' };
    }
    posInFlight = true;
    setPosButtonsDisabled(true);
    const body = wrapRequest(numberContent);
    if (wrongStore) {
      body.serviceSpecialData_Json.target = 'wrong-target-000';
      body.account = 'wrong-store';
    }
    persistCloudForm();
    const mode = document.getElementById('fld-mode').value;
    const secret = buildConfig().posSignSecret;
    const signSecret = secret || (mode === 'local' ? 'local-poc-unsigned' : '');
    if (!signSecret) {
      showUserBanner('請在進階設定輸入測試環境專用 POS 金鑰');
      pushLog({ kind: 'posReceiver', summary: '叫號失敗 · 未設定 POS 金鑰' });
      posInFlight = false;
      setPosButtonsDisabled(false);
      return { isSuccess: false, information: '未設定 POS 金鑰' };
    }
    const signed = await PosSign.applyPosSignature(body, signSecret, wrongSign);
    const wire =
      signed && typeof signed.wireText === 'string'
        ? signed.wireText
        : signed && signed.__wireText
          ? signed.__wireText
          : signed;
    try {
      const res = await cloudCall(function () {
        return transport.cloudApi.posReceiver(wire);
      });
      window.__controllerTelemetry.lastPosResponse = res;
      if (typeof res.seq === 'number') {
        lastBoardSeq = res.seq;
        window.__controllerTelemetry.lastBoardSeq = lastBoardSeq;
      }
      const userMsg = formatPosUserMessage(res);
      showPosClockWarning(res);
      pushLog({
        kind: 'posReceiver',
        summary:
          '叫號回應 isSuccess=' +
          res.isSuccess +
          ' · ' +
          (userMsg || res.information || '') +
          (res.seq ? ' seq=' + res.seq : ''),
        response: res,
      });
      const boxOffline = res && res.boxOnline === false;
      if (res && (res.isSuccess === false || boxOffline)) {
        showUserBanner(userMsg || '叫號未成功，請查看原因');
      } else {
        showUserBanner('');
      }
      await refreshBoardLists();
      return res;
    } catch (e) {
      const info = e.response && e.response.information ? e.response.information : e.message;
      pushLog({ kind: 'posReceiver', summary: 'posReceiver 失敗 · ' + info, response: e.response });
      if (e && e.message === 'cable_pull_pause') {
        showUserBanner('拔線測試中，API 已暫停');
      } else {
        showUserBanner(info || '叫號送出失敗');
      }
      throw e;
    } finally {
      posInFlight = false;
      setPosButtonsDisabled(false);
    }
  }

  async function posSendRaw(body) {
    try {
      const res = await cloudCall(function () {
        return transport.cloudApi.posReceiver(body);
      });
      pushLog({ kind: 'posReceiver', summary: 'posReceiver raw · ' + (res.information || ''), response: res });
      return res;
    } catch (e) {
      const info = e.response && e.response.information ? e.response.information : e.message;
      pushLog({ kind: 'posReceiver', summary: 'posReceiver 失敗 · ' + info, response: e.response });
      throw e;
    }
  }

  async function mergeCloudLogs() {
    if (!transport || !transport.readReceiveLogs) return;
    try {
      const rcv = await transport.readReceiveLogs(40);
      const cmds = transport.readCommands ? await transport.readCommands(40) : [];
      rcv.forEach(function (row) {
        pushLog({ kind: 'cloud-receive', summary: '[cloud] ' + JSON.stringify(row.data), cloud: true });
      });
      cmds.forEach(function (row) {
        pushLog({ kind: 'cloud-command', summary: '[cloud] ' + JSON.stringify(row.data), cloud: true });
      });
      pushLog({ summary: '已合併雲端紀錄 receive=' + rcv.length + ' commands=' + cmds.length });
    } catch (e) {
      pushLog({ summary: '合併雲端紀錄失敗 ' + (e.message || '') });
    }
  }

  function renderTicketLists(board) {
    const prep = document.getElementById('list-prep');
    const ready = document.getElementById('list-ready');
    prep.innerHTML = '';
    ready.innerHTML = '';
    const list = board && board.tickets ? board.tickets : [];
    list.forEach(function (t) {
      const li = document.createElement('li');
      li.textContent = t.no + ' (' + t.status + ')';
      (t.status === 'ready' ? ready : prep).appendChild(li);
    });
  }

  function simulationFrozenKeepsLocalTickets() {
    return storeSimulationHost && storeSimulationHost.isFrozen && storeSimulationHost.isFrozen();
  }

  function simulationRunningKeepsLocalTickets() {
    return storeSimulationHost && storeSimulationHost.isRunning && storeSimulationHost.isRunning();
  }

  async function refreshBoardLists() {
    if (!transport) return;
    const doc = await transport.readBoard();
    if (doc && doc.data) {
      if (simulationFrozenKeepsLocalTickets() || simulationRunningKeepsLocalTickets()) {
        lastBoardSeq = Number(doc.data.seq) || lastBoardSeq;
        window.__controllerTelemetry.lastBoardSeq = lastBoardSeq;
        renderTicketLists({ tickets: tickets });
        tickClock();
        return;
      }
      tickets = CloudTicketReadback.mapCloudBoardTicketsToLocal(
        doc.data.tickets || [],
        Validate.parseSourceType,
      );
      lastBoardSeq = Number(doc.data.seq) || lastBoardSeq;
      window.__controllerTelemetry.lastBoardSeq = lastBoardSeq;
      renderTicketLists(doc.data);
      tickClock();
    }
  }

  async function pollDevice() {
    if (!transport || !connected) return;
    const deviceId = document.getElementById('fld-device').value.trim() || 'stb-01';
    try {
      const dev = await transport.readDevice(deviceId);
      const last = dev && dev.data ? dev.data.lastSeen : '';
      if (last && isRealBoardBoxDevice(dev.data)) {
        lastHeartbeatAt = formatHeartbeatDisplay(last);
        const age = Date.now() - Date.parse(last);
        deviceOnline = age < heartbeatTimeoutMs();
      } else {
        deviceOnline = false;
        if (!last || !isRealBoardBoxDevice(dev && dev.data)) {
          lastHeartbeatAt = '';
        }
      }
      const mode = document.getElementById('fld-mode').value;
      refreshBoardLinkHint(mode);
      setConnectedState(true, mode);
      tickClock();
    } catch (e) {
      /* ignore */
    }
  }

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function () {
      publishLocalPocTargetFromForm();
      pollDevice();
      refreshBoardLists().catch(function () {});
    }, 4000);
  }

  let connectInFlight = false;
  let posInFlight = false;
  let autoConnectPending = false;
  let allowWarmTransportReuse = false;
  let cloudAuthWarmKey = '';
  /** @type {Promise<void>|null} */
  let cloudAuthWarmPromise = null;
  let storeListPollTimer = null;
  let storeListFetchInFlight = false;
  let storeListFetchError = '';
  /** @type {null | { code: string, message: string }} */
  let storeAccessBlocked = null;
  /** @type {Array<object>} */
  let cloudStoreRows = [];
  /** @type {ReturnType<typeof window.QMS.Controller.UniversalStoreHost.createUniversalStoreHost> | null} */
  let universalStoreHost = null;

  const STORE_LIST_POLL_MS = StoreList ? StoreList.STORE_LIST_POLL_MS : 30000;

  function cloudConnectFingerprint(transportMode, config) {
    const cfg = config || {};
    const modeEl = document.getElementById('fld-mode');
    const mode = modeEl ? modeEl.value : 'local';
    const parts = [transportMode];
    if (mode !== 'cloud') {
      parts.push(storeId());
    }
    parts.push(
      cfg.functionsBaseUrl || '',
      cfg.projectId || '',
      cfg.apiKey || '',
      cfg.gateway || '',
    );
    return parts.join('\0');
  }

  async function reconnectCloudForStoreChange() {
    if (!isCloudPickerMode()) {
      await connect();
      return;
    }
    if (isUrlStoreParamBlocked()) {
      ensureUrlStoreBlockedState();
      syncActionButtonStates();
      return;
    }
    if (storeAccessBlocked) {
      syncActionButtonStates();
      return;
    }
    if (!validateCurrentStoreFormatOrBlock()) {
      setConnectedState(false, '');
      stopStoreListPolling();
      syncActionButtonStates();
      return;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    const mode = document.getElementById('fld-mode').value;
    const transportMode = mode === 'firestore' ? 'firestore' : mode;
    const config = buildConfig(mode);
    const existingSession = transport && transport.session ? transport.session : null;
    connected = false;
    setConnectedState(false, '');
    syncActionButtonStates();
    if (!existingSession) {
      await connect();
      return;
    }
    disposeTransport();
    transport = window.QMS.Transport.Firestore.createFirestoreTransport({
      storeId: outboundStoreId(),
      config: config,
      session: existingSession,
    });
    try {
      connected = true;
      await refreshBoardLists();
      await pollDevice();
      pushLog({ summary: '換店 ' + storeId() });
      startPolling();
      await refreshStoreListFromCloud();
      startStoreListPolling();
      setConnectedState(true, mode);
    } catch (e) {
      connected = false;
      setConnectedState(false, '');
      presentConnectError(e);
    }
    syncActionButtonStates();
  }

  function disposeTransport() {
    if (transport && transport.destroy) {
      transport.destroy();
    }
    transport = null;
  }

  function startCloudAuthWarm() {
    syncBundledApiKeyFromStorage();
    const modeEl = document.getElementById('fld-mode');
    if (!modeEl) {
      return;
    }
    const mode = modeEl.value;
    if (mode !== 'cloud' && mode !== 'firestore') {
      return;
    }
    if (mode === 'cloud' && !CloudSettings.isComplete(readCloudForm())) {
      return;
    }
    const transportMode = mode === 'firestore' ? 'firestore' : mode;
    const config = buildConfig(mode);
    if ((mode === 'cloud' || mode === 'firestore') && !config.functionsBaseUrl) {
      return;
    }
    const fingerprint = cloudConnectFingerprint(transportMode, config);
    if (transport && cloudAuthWarmKey === fingerprint && cloudAuthWarmPromise) {
      return;
    }
    disposeTransport();
    cloudAuthWarmKey = fingerprint;
    cloudAuthWarmPromise = null;
    transport = window.QMS.Transport.createTransport(transportMode, {
      storeId: transportStoreIdForCloudAuth(),
      config: config,
      role: 'controller',
      deviceId: 'controller-web',
    });
    if (transport.session && transport.session.ensureIdToken) {
      cloudAuthWarmPromise = transport.session.ensureIdToken();
    }
  }

  function setConnectButtonDisabled(disabled) {
    void disabled;
    syncActionButtonStates();
  }

  function setPosButtonsDisabled(disabled) {
    void disabled;
    syncActionButtonStates();
  }

  async function connect() {
    if (connectInFlight) {
      return;
    }
    if (isUrlStoreParamBlocked()) {
      ensureUrlStoreBlockedState();
      syncActionButtonStates();
      return;
    }
    if (storeAccessBlocked && !isCloudPendingStorePickBlock()) {
      syncActionButtonStates();
      return;
    }
    syncBundledApiKeyFromStorage();
    connectInFlight = true;
    setConnectButtonDisabled(true);
    clearStoreAccessBlocked();
    hideStoreNotAllowedBanner();
    if (isCloudPickerMode() && outboundStoreId() && !validateCurrentStoreFormatOrBlock()) {
      connectInFlight = false;
      setConnectButtonDisabled(false);
      setConnectedState(false, '');
      syncActionButtonStates();
      return;
    }
    pinLocalPocTargets();
    pinCloudDeviceDefaults();
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    connected = false;
    setConnectedState(false, '');
    const mode = document.getElementById('fld-mode').value;
    if (mode === 'cloud' && !CloudSettings.isComplete(readCloudForm())) {
      showUserBanner('請先在進階設定填寫雲端設定');
      syncCloudUi();
      connectInFlight = false;
      setConnectButtonDisabled(false);
      return;
    }
    const deviceId = document.getElementById('fld-device').value.trim() || 'stb-01';
    const transportMode = mode === 'firestore' ? 'firestore' : mode;
    const config = buildConfig(mode);
    if ((mode === 'cloud' || mode === 'firestore') && !config.functionsBaseUrl) {
      showUserBanner('雲端連線設定不完整');
      connectInFlight = false;
      setConnectButtonDisabled(false);
      return;
    }
    const fingerprint = cloudConnectFingerprint(transportMode, config);
    const reuseWarmTransport =
      allowWarmTransportReuse && transport && cloudAuthWarmKey === fingerprint;
    const authStoreUsedForTransport = transportStoreIdForCloudAuth();
    if (!reuseWarmTransport) {
      disposeTransport();
      cloudAuthWarmKey = '';
      cloudAuthWarmPromise = null;
      transport = window.QMS.Transport.createTransport(transportMode, {
        storeId: authStoreUsedForTransport,
        config: config,
        role: 'controller',
        deviceId: 'controller-web',
      });
      cloudAuthWarmKey = fingerprint;
    }
    try {
      if (cloudAuthWarmPromise && cloudAuthWarmKey === fingerprint) {
        await cloudAuthWarmPromise;
        cloudAuthWarmPromise = null;
      } else if (transport.session && transport.session.ensureIdToken) {
        await transport.session.ensureIdToken();
      }
      await ensureLocalPocDeviceStub();
      const outboundBeforeList = outboundStoreId();
      const sessionAfterAuth = transport && transport.session ? transport.session : null;
      if (mode === 'cloud') {
        suppressUniversalStoreHostNotify = true;
        try {
          await refreshStoreListFromCloud();
        } finally {
          suppressUniversalStoreHostNotify = false;
        }
        const outboundAfterList = outboundStoreId();
        if (!outboundAfterList) {
          validateCurrentStoreFormatOrBlock();
          connected = false;
          setConnectedState(false, '');
          connectInFlight = false;
          setConnectButtonDisabled(false);
          syncActionButtonStates();
          return;
        }
        if (!validateCurrentStoreFormatOrBlock()) {
          connected = false;
          setConnectedState(false, '');
          connectInFlight = false;
          setConnectButtonDisabled(false);
          syncActionButtonStates();
          return;
        }
        const transportNeedsRebind =
          Boolean(outboundAfterList) &&
          (!outboundBeforeList ||
            outboundAfterList !== outboundBeforeList ||
            authStoreUsedForTransport !== outboundAfterList);
        if (transportNeedsRebind && sessionAfterAuth) {
          disposeTransport();
          transport = window.QMS.Transport.Firestore.createFirestoreTransport({
            storeId: outboundStoreId(),
            config: config,
            session: sessionAfterAuth,
          });
        }
        startStoreListPolling();
      }
      connected = true;
      hideStoreNotAllowedBanner();
      setConnectedState(true, mode);
      await refreshBoardLists();
      await pollDevice();
      pushLog({ summary: '連線 ' + mode + ' store=' + storeId() + ' device=' + deviceId });
      startPolling();
      await mergeCloudLogs();
    } catch (e) {
      setConnectedState(false, '');
      presentConnectError(e);
      if (storeAccessBlocked) {
        stopStoreListPolling();
      }
      throw e;
    } finally {
      connectInFlight = false;
      setConnectButtonDisabled(false);
    }
  }

  async function sendCommand(type, params) {
    if (commandInFlight) {
      showUserBanner('指令送出中，請稍候');
      syncActionButtonStates();
      return;
    }
    const DevCmd = window.QMS.Transport.DevCommandValidation;
    const SendTiming = window.QMS.Controller.SendTiming;
    const sentAtMs = SendTiming ? SendTiming.readSendTimestampMs() : Date.now();
    const deviceId = document.getElementById('fld-device').value.trim() || 'stb-01';
    const built = DevCmd
      ? DevCmd.buildDevCommandRequest({
          storeId: outboundStoreId(),
          deviceId: deviceId,
          type: type,
          params: params || {},
          sentAtMs: sentAtMs,
        })
      : {
          ok: true,
          body: {
            storeId: outboundStoreId(),
            deviceId: deviceId,
            type: type,
            params: params || {},
            sentAtMs: sentAtMs,
          },
        };
    if (!built.ok) {
      presentDevCommandError(
        {
          status: 400,
          response: { code: built.code, message: built.message },
        },
        built.code,
      );
      return;
    }
    commandInFlight = true;
    setCommandButtonsDisabled(true);
    try {
      const res = await cloudCall(function () {
        return transport.cloudApi.devCommand(built.body);
      });
      showPosClockWarning(res);
      hideCommandErrorAlert();
      pushLog({ summary: '指令 ' + type, kind: 'command', response: res });
    } catch (e) {
      presentDevCommandError(e);
    } finally {
      commandInFlight = false;
      setCommandButtonsDisabled(false);
    }
  }

  function addTicketLocal(status, sourceKey, no) {
    const ticket = {
      no: no || allocateOrderNumber(),
      status: status || document.getElementById('fld-status').value,
      sourceKey: sourceKey || document.getElementById('fld-source').value,
      updatedAt: new Date().toISOString(),
    };
    tickets.push(ticket);
    return ticket;
  }

  function simulationNowMs() {
    if (simulationTestNowMs != null) {
      return simulationTestNowMs;
    }
    return Date.now();
  }

  function simulationRng() {
    if (simulationTestRng) {
      return simulationTestRng();
    }
    return Math.random();
  }

  function simulationProjectId() {
    const form = readCloudForm();
    return (form && form.projectId) || 'milksha-qms-dev';
  }

  function syncSimulationNumberFieldFromTickets() {
    const Sim = window.QMS.Controller.StoreSimulation;
    if (!Sim) {
      return;
    }
    const maxNo = Sim.maxNumericTicketNo(tickets);
    if (maxNo > 0) {
      document.getElementById('fld-no').value = Sim.formatOrderNo(maxNo + 1);
    }
  }

  function ensureStoreSimulationHost() {
    const Host = window.QMS.Controller.StoreSimulationHost;
    if (!Host || storeSimulationHost) {
      return storeSimulationHost;
    }
    storeSimulationHost = Host.createStoreSimulationHost({
      now: simulationNowMs,
      rng: simulationRng,
      storeId: storeId,
      projectId: simulationProjectId,
      getTickets: function () {
        return tickets.slice();
      },
      setTickets: function (list) {
        tickets = list.map(function (t) {
          return {
            no: t.no,
            status: t.status,
            sourceKey: t.sourceKey || 'store',
            updatedAt: t.updatedAt || new Date().toISOString(),
          };
        });
        renderTicketLists({ tickets: tickets });
        syncSimulationNumberFieldFromTickets();
      },
      sendBoard: function () {
        return posSend(ticketsToNc(), false);
      },
      showBanner: showUserBanner,
      onStatus: function (line) {
        const el = document.getElementById('sim-status');
        if (el) {
          el.textContent = line;
        }
      },
    });
    return storeSimulationHost;
  }

  function stopStoreSimulation(reason) {
    if (!storeSimulationHost) {
      return;
    }
    storeSimulationHost.stop(reason || 'user_stop');
    syncActionButtonStates();
  }

  function startStoreSimulation(mode) {
    if (!requireConnect()) {
      return;
    }
    const host = ensureStoreSimulationHost();
    if (!host) {
      return;
    }
    if (host.isRunning() && host.getMode() === mode) {
      return;
    }
    const started = host.start(mode);
    if (started) {
      pushLog({ summary: '持續模擬門市 · ' + (mode === 'peak' ? '尖峰' : '一般') });
    }
    syncActionButtonStates();
  }

  function urlStoreParam() {
    return new URLSearchParams(window.location.search).get('store') || '';
  }

  function isCloudPickerMode() {
    const modeEl = document.getElementById('fld-mode');
    return modeEl && modeEl.value === 'cloud';
  }

  function setStoreListFetchError(line) {
    storeListFetchError = line || '';
    const el = document.getElementById('store-list-fetch-hint');
    if (!el) {
      return;
    }
    if (!storeListFetchError) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.textContent = storeListFetchError;
    el.hidden = false;
  }

  function initUniversalStoreHostIfCloud() {
    if (!isCloudPickerMode() || universalStoreHost) {
      return;
    }
    const Host = window.QMS.Controller.UniversalStoreHost;
    if (!Host || !document.getElementById('store-combobox')) {
      return;
    }
    universalStoreHost = Host.createUniversalStoreHost({
      onStoreCommitted: function () {
        if (!isCloudPickerMode() || isUrlStoreParamBlocked()) {
          return;
        }
        clearStoreAccessBlocked();
        hideStoreNotAllowedBanner();
        deviceOnline = false;
        lastHeartbeatAt = '';
        boardLinkHint = '';
        updateBoardLinks();
        if (!connected) {
          connect().catch(function () {});
          return;
        }
        reconnectCloudForStoreChange().catch(function () {});
      },
      onInitialStoreResolved: function () {
        if (!isCloudPickerMode() || suppressUniversalStoreHostNotify || connectInFlight) {
          return;
        }
        if (isUrlStoreParamBlocked()) {
          return;
        }
        if (!connected) {
          connect().catch(function () {});
          return;
        }
        reconnectCloudForStoreChange().catch(function () {});
      },
    });
    universalStoreHost.wireEvents();
    universalStoreHost.bootstrap();
    syncUniversalUrlStoreMenuLock();
  }

  function renderCloudStoreSelect(stores, selectedId) {
    if (universalStoreHost && universalStoreHost.isActive()) {
      cloudStoreRows = StoreList.filterStoresForUniversalPicker(stores || []);
      universalStoreHost.setCloudStores(stores || [], selectedId || storeId());
      return;
    }
    const sel = document.getElementById('fld-store');
    if (!sel || !StoreList) {
      return;
    }
    const pinned = urlStoreParam();
    const current = String(selectedId || sel.value || '').trim() || storeId();
    let rows = StoreList.mergePinnedStore(stores || [], current);
    rows = StoreList.filterStoresForPicker(rows, pinned);
    if (StoreList.filterStoresForOperatorPicker) {
      rows = StoreList.filterStoresForOperatorPicker(rows, pinned);
    }
    rows = StoreList.sortStoresByStoreId(rows);
    cloudStoreRows = rows;
    const prev = current;
    sel.innerHTML = '';
    rows.forEach(function (store) {
      const meta = StoreList.formatStoreOptionMeta(store);
      const opt = document.createElement('option');
      opt.value = store.storeId;
      opt.textContent = meta.text;
      opt.className = meta.onlineClass;
      sel.appendChild(opt);
    });
    if (prev && rows.some(function (s) { return s.storeId === prev; })) {
      sel.value = prev;
    } else if (rows.length) {
      const def = Validate.DEFAULT_HOME_BOARD_STORE_ID || 'c030020';
      const hasDef = rows.some(function (s) { return s.storeId === def; });
      sel.value = hasDef ? def : rows[0].storeId;
    }
  }

  function ensureMinimalCloudStoreSelect() {
    const sel = document.getElementById('fld-store');
    if (!sel) {
      return;
    }
    const Universal = window.QMS.Controller.UniversalStorePicker;
    const fromUrl = urlStoreParam();
    let saved = '';
    try {
      saved =
        Universal && Universal.LAST_STORE_STORAGE_KEY
          ? localStorage.getItem(Universal.LAST_STORE_STORAGE_KEY) || ''
          : '';
    } catch (e) {
      saved = '';
    }
    const initial = Universal
      ? Universal.resolveInitialUniversalStoreId({
          urlStore: fromUrl,
          savedStore: saved,
          enabledStores: cloudStoreRows,
        })
      : fromUrl || Validate.DEFAULT_HOME_BOARD_STORE_ID || 'c030020';
    sel.innerHTML = '';
    const opt = document.createElement('option');
    opt.value = initial;
    opt.textContent = initial + ' (' + initial + ') · offline';
    opt.className = 'store-offline';
    sel.appendChild(opt);
    sel.value = initial;
  }

  function initStoreSelect() {
    if (isCloudPickerMode()) {
      initUniversalStoreHostIfCloud();
      if (!universalStoreHost) {
        ensureMinimalCloudStoreSelect();
        const fromUrl = urlStoreParam();
        const Universal = window.QMS.Controller.UniversalStorePicker;
        if (fromUrl && Universal && Universal.canOperateStore(fromUrl)) {
          document.getElementById('fld-store').value = fromUrl;
        }
      }
      return;
    }
    const sel = document.getElementById('fld-store');
    const fromUrl = urlStoreParam();
    const operatorIds =
      StoreList && StoreList.OPERATOR_PICKER_STORE_IDS ? StoreList.OPERATOR_PICKER_STORE_IDS : null;
    let rows = Validate.STORES.slice();
    if (operatorIds) {
      rows = rows.filter(function (s) {
        return operatorIds.has(s.id) || (fromUrl && s.id === fromUrl);
      });
      if (fromUrl && !rows.some(function (s) { return s.id === fromUrl; })) {
        rows.push({
          id: fromUrl,
          name: fromUrl,
          merchant_id: 'milksha',
          account: fromUrl,
          target: Validate.milkshaTargetForAccount(fromUrl),
        });
      }
    }
    rows.forEach(function (s) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.name + ' (' + s.id + ')';
      if (s.id === (Validate.DEFAULT_HOME_BOARD_STORE_ID || 'c030020')) {
        opt.selected = true;
      }
      sel.appendChild(opt);
    });
    if (fromUrl) {
      sel.value = fromUrl;
    }
  }

  function stopStoreListPolling() {
    if (storeListPollTimer) {
      clearInterval(storeListPollTimer);
      storeListPollTimer = null;
    }
  }

  async function refreshStoreListFromCloud() {
    if (!isCloudPickerMode() || !transport || !transport.session) {
      return;
    }
    if (storeListFetchInFlight) {
      return;
    }
    storeListFetchInFlight = true;
    const sel = document.getElementById('fld-store');
    const keepValue = sel ? sel.value : storeId();
    try {
      const config = buildConfig('cloud');
      const payload = await StoreList.fetchListStores(config, transport.session);
      const stores = payload && Array.isArray(payload.stores) ? payload.stores : [];
      renderCloudStoreSelect(stores, keepValue);
      setStoreListFetchError('');
    } catch (e) {
      if (StoreList) {
        setStoreListFetchError(StoreList.listStoresErrorLine(e));
      }
    } finally {
      storeListFetchInFlight = false;
    }
  }

  function storeListPollIntervalMs() {
    try {
      const host = window.location && window.location.hostname;
      const local = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
      if (local) {
        const testMs = Number(new URLSearchParams(window.location.search).get('testStoreListPollMs'));
        if (Number.isFinite(testMs) && testMs >= 500) {
          return testMs;
        }
      }
    } catch (e) {
      /* ignore */
    }
    return STORE_LIST_POLL_MS;
  }

  function startStoreListPolling() {
    stopStoreListPolling();
    if (!isCloudPickerMode()) {
      return;
    }
    const intervalMs = storeListPollIntervalMs();
    storeListPollTimer = setInterval(function () {
      if (document.hidden) {
        return;
      }
      refreshStoreListFromCloud().catch(function () {});
    }, intervalMs);
  }

  function onStorePickerVisibilityChange() {
    if (!isCloudPickerMode()) {
      return;
    }
    if (!document.hidden) {
      refreshStoreListFromCloud().catch(function () {});
    }
  }

  function initSourceSelect() {
    const sel = document.getElementById('fld-source');
    SOURCE_OPTIONS.forEach(function (s) {
      const opt = document.createElement('option');
      opt.value = s.key;
      opt.textContent = s.label;
      sel.appendChild(opt);
    });
  }

  function initQuickSendSourceSelect() {
    const sel = document.getElementById('fld-quick-source');
    if (!sel || !SendNumberModule) {
      return;
    }
    sel.innerHTML = '';
    SendNumberModule.QUICK_SEND_SOURCE_OPTIONS.forEach(function (s) {
      const opt = document.createElement('option');
      opt.value = s.key;
      opt.textContent = s.label;
      if (s.key === SendNumberModule.DEFAULT_SOURCE_KEY) {
        opt.selected = true;
      }
      sel.appendChild(opt);
    });
  }

  function initMobileZones() {
    function applyLayout() {
      document.querySelectorAll('.zone').forEach(function (z) {
        const body = z.querySelector('.zone-body');
        const btn = z.querySelector('.zone-toggle');
        if (!body) {
          return;
        }
        if (!btn) {
          body.hidden = false;
          return;
        }
        const def = z.getAttribute('data-default-expanded') === '1';
        const open = btn.getAttribute('aria-expanded') === 'true';
        if (btn.getAttribute('data-user-toggled') !== '1') {
          btn.setAttribute('aria-expanded', def ? 'true' : 'false');
          body.hidden = !def;
        } else {
          body.hidden = !open;
        }
      });
    }
    document.querySelectorAll('.zone-toggle').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const open = btn.getAttribute('aria-expanded') === 'true';
        btn.setAttribute('aria-expanded', open ? 'false' : 'true');
        btn.setAttribute('data-user-toggled', '1');
        const body = btn.parentElement.querySelector('.zone-body');
        if (body) {
          body.hidden = open;
        }
      });
    });
    applyLayout();
  }

  function syncLocalModeNotice() {
    const el = document.getElementById('local-mode-notice');
    if (!el) return;
    el.hidden = document.getElementById('fld-mode').value !== 'local';
  }

  document.getElementById('fld-mode').addEventListener('change', function () {
    stopStoreListPolling();
    initStoreSelect();
    syncCloudUi();
    updateBoardLinks();
    syncActionButtonStates();
  });
  document.getElementById('fld-store').addEventListener('change', function () {
    updateBoardLinks();
    if (universalStoreHost && universalStoreHost.isActive()) {
      return;
    }
    if (!isCloudPickerMode()) {
      return;
    }
    clearStoreAccessBlocked();
    hideStoreNotAllowedBanner();
    deviceOnline = false;
    lastHeartbeatAt = '';
    boardLinkHint = '';
    reconnectCloudForStoreChange().catch(function () {});
  });
  document.addEventListener('visibilitychange', onStorePickerVisibilityChange);
  document.getElementById('fld-pos-sign-key').addEventListener('input', function () {
    if (ControllerSecrets) {
      ControllerSecrets.savePosSignSecret(document.getElementById('fld-pos-sign-key').value);
    }
  });
  ['fld-cloud-project', 'fld-cloud-apikey', 'fld-cloud-region', 'fld-device'].forEach(
    function (id) {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener('input', function () {
          syncCloudUi();
          updateBoardLinks();
        });
      }
    },
  );
  document.getElementById('btn-gen-board-link').addEventListener('click', function () {
    persistCloudForm();
    updateBoardLinks();
    showUserBanner('');
  });

  document.getElementById('btn-connect').addEventListener('click', function () {
    connect().catch(function (e) {
      setConnectedState(false, '');
      pushLog({ summary: '連線失敗 ' + e.message });
    });
  });

  document.getElementById('btn-add-ticket').addEventListener('click', function () {
    if (!requireConnect()) return;
    const no = allocateOrderNumber();
    document.getElementById('fld-no').value = no;
    addTicketLocal(undefined, undefined, no);
    posSend(ticketsToNc(), false)
      .then(function (res) {
        if (res && res.staleList) {
          return;
        }
        bumpNumberFieldAfterSend(no);
      })
      .catch(function () {});
  });

  document.getElementById('btn-one-ready').addEventListener('click', function () {
    if (!requireConnect()) return;
    let changed = false;
    for (let i = 0; i < tickets.length; i += 1) {
      if (tickets[i].status === 'preparing') {
        tickets[i].status = 'ready';
        tickets[i].updatedAt = new Date().toISOString();
        changed = true;
        break;
      }
    }
    if (!changed) {
      showUserBanner('沒有準備中的訂單');
      pushLog({ summary: '一鍵可取餐：沒有準備中的訂單' });
      return;
    }
    posSend(ticketsToNc(), false).catch(function (e) {
      showUserBanner((e && e.message) || '叫號送出失敗');
    });
  });

  document.getElementById('btn-pickup-scan').addEventListener('click', function () {
    if (!requireConnect()) return;
    const scan = document.getElementById('fld-pickup-scan').value.trim();
    if (!scan) {
      showUserBanner('請輸入或掃描取餐號碼');
      return;
    }
    tickets = tickets.filter(function (t) {
      return !(t.status === 'ready' && t.no === scan);
    });
    document.getElementById('fld-pickup-scan').value = '';
    posSend(ticketsToNc(), false).catch(function (e) {
      showUserBanner((e && e.message) || '叫號送出失敗');
    });
  });

  document.getElementById('btn-send-board').addEventListener('click', function () {
    if (!requireConnect()) return;
    posSend(ticketsToNc(), false).catch(function () {});
  });

  document.getElementById('btn-clear-board').addEventListener('click', function () {
    if (!requireConnect()) return;
    tickets = [];
    if (transportUsesDevCommandNumbers()) {
      sendCommand('clear_now', {}).catch(function () {});
      return;
    }
    posSend([], false).catch(function () {});
  });

  document.getElementById('btn-bad-sign').addEventListener('click', function () {
    if (!requireConnect()) return;
    posSend(ticketsToNc(), true, false).catch(function () {});
  });

  document.getElementById('btn-bad-store').addEventListener('click', function () {
    if (!requireConnect()) return;
    posSend(ticketsToNc(), false, true).catch(function () {});
  });

  document.getElementById('btn-bad-format').addEventListener('click', function () {
    if (!requireConnect()) return;
    posSendRaw({ merchant_id: 'x' }).catch(function () {});
  });

  document.getElementById('btn-send-tammy').addEventListener('click', function () {
    if (!requireConnect()) return;
    try {
      const body = JSON.parse(document.getElementById('fld-tammy').value);
      const nc = body.serviceSpecialData_Json.data.number_content;
      tickets = TodayBoard.numberContentToTickets(nc).map(function (t) {
        return Object.assign({ sourceKey: ticketSourceKey(t) }, t);
      });
      posSend(nc, false).catch(function () {});
    } catch (e) {
      pushLog({ summary: 'Tammy JSON 解析失敗' });
    }
  });

  document.getElementById('btn-gen-normal').addEventListener('click', function () {
    startStoreSimulation('normal');
  });

  function sendQuickDemoNumber() {
    hideQuickSendSuccess();
    if (!requireConnect()) {
      return;
    }
    const sourceKey = readQuickSendSourceKey();
    const rawNo = readQuickSendRawNumber();
    const fldNoEl = document.getElementById('fld-no');
    const fldNoBefore = fldNoEl ? String(fldNoEl.value || '').trim() : '';
    const quickSyncedWithFldNo = rawNo.trim() === fldNoBefore;
    let no = rawNo;
    if (SendNumberModule && SendNumberModule.validateQuickSendNumber) {
      const validated = SendNumberModule.validateQuickSendNumber(sourceKey, rawNo || allocateOrderNumber());
      if (!validated.ok) {
        setQuickSendValidationError(validated.message);
        return;
      }
      setQuickSendValidationError('');
      no = validated.normalized;
      const quickEl = document.getElementById('fld-quick-no');
      if (quickEl) {
        quickEl.value = no;
      }
      document.getElementById('fld-no').value = no;
    } else {
      no = no || allocateOrderNumber();
    }
    const ticket = {
      no: no,
      status: readQuickSendStatus(),
      sourceKey: sourceKey,
      updatedAt: new Date().toISOString(),
    };
    const ticketCountBefore = tickets.length;
    tickets.push(ticket);
    posSend(ticketsToNc(), false)
      .then(function (res) {
        if (res && res.staleList) {
          showQuickSendSuccess(ticket);
          return;
        }
        if (res && res.isSuccess === false) {
          tickets.splice(ticketCountBefore);
          const failMsg =
            res && res.information ? String(res.information) : '叫號送出失敗';
          setQuickSendValidationError(failMsg);
          return;
        }
        showQuickSendSuccess(ticket);
        if (sourceKey === 'store') {
          bumpNumberFieldAfterSend(no);
          if (quickSyncedWithFldNo && fldNoEl) {
            const quickEl = document.getElementById('fld-quick-no');
            if (quickEl) {
              quickEl.value = fldNoEl.value;
            }
          }
        }
      })
      .catch(function (e) {
        const BoardRefresh = window.QMS.Transport.BoardRefreshAfterCommand;
        if (BoardRefresh && BoardRefresh.isSupersededInflightReadAbort(e)) {
          return;
        }
        if (CmdErrors && CmdErrors.isStaleListConflict && CmdErrors.isStaleListConflict(e)) {
          hideCommandErrorAlert();
          showUserBanner('');
          refreshBoardLists().catch(function () {});
          return;
        }
        tickets.splice(ticketCountBefore);
        hideQuickSendSuccess();
        const quickMsg =
          CmdErrors && CmdErrors.devCommandUserMessage
            ? CmdErrors.devCommandUserMessage(e, {})
            : e && e.message
              ? String(e.message)
              : '叫號送出失敗';
        setQuickSendValidationError(quickMsg);
      });
  }

  document.getElementById('btn-send-numbers').addEventListener('click', function () {
    sendQuickDemoNumber();
  });
  ['fld-quick-no', 'fld-quick-source'].forEach(function (id) {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('input', function () {
        setQuickSendValidationError('');
      });
      el.addEventListener('change', function () {
        setQuickSendValidationError('');
      });
    }
  });

  document.getElementById('btn-gen-peak').addEventListener('click', function () {
    startStoreSimulation('peak');
  });

  document.getElementById('btn-sim-stop').addEventListener('click', function () {
    stopStoreSimulation('user_stop');
    pushLog({ summary: '持續模擬門市 · 已停止' });
  });

  document.addEventListener('visibilitychange', function () {
    if (storeSimulationHost) {
      storeSimulationHost.onVisibilityChange();
    }
  });

  document.getElementById('btn-offline').addEventListener('click', function () {
    if (!requireConnect()) return;
    sendCommand('simulate_offline', {}).catch(function () {});
  });
  document.getElementById('btn-restore').addEventListener('click', function () {
    if (!requireConnect()) return;
    sendCommand('restore', {}).catch(function () {});
  });
  document.getElementById('btn-slow').addEventListener('click', function () {
    if (!requireConnect()) return;
    const delayEl = document.getElementById('fld-delay');
    const DevCmd = window.QMS.Transport.DevCommandValidation;
    const ms = DevCmd && DevCmd.clampTimingMs ? DevCmd.clampTimingMs(delayEl.value) : Number(delayEl.value) || 3000;
    delayEl.value = String(ms);
    sendCommand('slow', { delayMs: ms }).catch(function () {});
  });
  document.getElementById('btn-cable-pull').addEventListener('click', function () {
    if (!requireConnect()) return;
    pauseCloud = true;
    window.__controllerTelemetry.pauseCloud = true;
    pushLog({ summary: '拔線測試：已暫停 outbound API', kind: 'network' });
    showUserBanner('拔線測試中，API 已暫停');
    syncActionButtonStates();
  });
  document.getElementById('btn-cable-restore').addEventListener('click', function () {
    if (!requireConnect()) return;
    pauseCloud = false;
    window.__controllerTelemetry.pauseCloud = false;
    pushLog({ summary: '拔線測試：已恢復 API', kind: 'network' });
    showUserBanner('');
    syncActionButtonStates();
  });

  document.getElementById('btn-clear-now').addEventListener('click', function () {
    requestClearBoardWithConfirm();
  });
  const btnClearMain = document.getElementById('btn-clear-board-main');
  if (btnClearMain) {
    btnClearMain.addEventListener('click', function () {
      requestClearBoardWithConfirm();
    });
  }
  const btnClearConfirm = document.getElementById('btn-clear-confirm');
  if (btnClearConfirm) {
    btnClearConfirm.addEventListener('click', function () {
      runClearBoardConfirmed();
    });
  }
  const btnClearCancel = document.getElementById('btn-clear-cancel');
  if (btnClearCancel) {
    btnClearCancel.addEventListener('click', function () {
      closeClearBoardModal();
    });
  }
  document.getElementById('btn-reload').addEventListener('click', function () {
    if (!requireConnect()) return;
    sendCommand('reload', {}).catch(function () {});
  });
  document.getElementById('btn-reboot').addEventListener('click', function () {
    if (!requireConnect()) return;
    sendCommand('reboot', {}).catch(function () {});
  });

  document.getElementById('btn-dup-list').addEventListener('click', function () {
    if (!requireConnect()) return;
    const nc = ticketsToNc();
    posSend(nc, false)
      .then(function () {
        return posSend(nc, false);
      })
      .catch(function () {});
    pushLog({ summary: '重送同一份名單（兩次）' });
  });

  document.getElementById('btn-late-old').addEventListener('click', function () {
    if (!requireConnect()) return;
    if (!transport || !transport.debugSetBoard) {
      pushLog({ summary: '此模式無 debugSetBoard' });
      return;
    }
    const staleSeq = Math.max(1, lastBoardSeq - 5);
    const board = TodayBoard.buildTodayBoard(storeId(), staleSeq, tickets, 'stale-test');
    transport.debugSetBoard(board);
    pushLog({ summary: '注入過舊 board seq=' + staleSeq });
  });

  document.getElementById('btn-refresh-logs').addEventListener('click', function () {
    if (!requireConnect()) return;
    mergeCloudLogs().catch(function () {});
  });

  document.getElementById('btn-export-json').addEventListener('click', function () {
    const blob = new Blob([JSON.stringify(logEntries, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'controller-logs.json';
    a.click();
  });

  document.getElementById('btn-export-csv').addEventListener('click', function () {
    const rows = ['at,kind,summary'];
    logEntries.forEach(function (e) {
      const line =
        '"' +
        (e.at || '').replace(/"/g, '""') +
        '","' +
        (e.kind || '').replace(/"/g, '""') +
        '","' +
        (e.summary || '').replace(/"/g, '""') +
        '"';
      rows.push(line);
    });
    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'controller-logs.csv';
    a.click();
  });

  document.getElementById('btn-clear-log').addEventListener('click', function () {
    logEntries = [];
    localStorage.removeItem(LOG_KEY);
    renderLogs();
  });

  document.getElementById('log-filter').addEventListener('input', function (ev) {
    logFilter = ev.target.value;
    renderLogs();
  });

  const commandErrorClose = document.getElementById('command-error-close');
  if (commandErrorClose) {
    commandErrorClose.addEventListener('click', hideCommandErrorAlert);
  }

  if (CloudSettings.reconcileLegacyStorageOnBoot) {
    CloudSettings.reconcileLegacyStorageOnBoot();
  }
  fillCloudForm(CloudSettings.load());
  syncBundledApiKeyFromStorage();
  const params = new URLSearchParams(window.location.search);
  const modeParam = params.get('mode');
  if (modeParam === 'firestore') {
    document.getElementById('fld-mode').value = 'firestore';
    document.getElementById('fld-use-emulator').checked = true;
  } else if (modeParam === 'cloud') {
    document.getElementById('fld-mode').value = 'cloud';
  } else if (modeParam === 'local') {
    document.getElementById('fld-mode').value = 'local';
  } else if (CloudSettings.prefersDefaultCloudMode && CloudSettings.prefersDefaultCloudMode()) {
    document.getElementById('fld-mode').value = 'cloud';
  } else {
    document.getElementById('fld-mode').value = 'local';
  }
  if (params.get('gateway')) {
    document.getElementById('fld-gateway').value = params.get('gateway');
  }
  document.getElementById('fld-tammy').value = JSON.stringify(Validate.TAMMY_SAMPLE_REQUEST, null, 2);

  if (isCloudPickerMode()) {
    validateBlockedUrlStoreParam();
  }
  initStoreSelect();
  if (isCloudPickerMode()) {
    if (isUrlStoreParamBlocked()) {
      syncUniversalUrlStoreMenuLock();
    }
    if (storeAccessBlocked && !isCloudPendingStorePickBlock()) {
      syncActionButtonStates();
    } else if (outboundStoreId() && !validateCurrentStoreFormatOrBlock()) {
      syncActionButtonStates();
    }
  }
  initSourceSelect();
  initQuickSendSourceSelect();
  initActionBlockReasons();
  initMobileZones();
  syncCloudUi();
  updateBoardLinks();
  loadLogs();
  clockTimer = setInterval(tickClock, 1000);
  tickClock();

  syncActionButtonStates();

  window.__controller = {
    validateQuickSendNumber: function (sourceKey, raw) {
      return SendNumberModule && SendNumberModule.validateQuickSendNumber
        ? SendNumberModule.validateQuickSendNumber(sourceKey, raw)
        : { ok: false, message: 'unavailable' };
    },
    getTickets: function () {
      return tickets.slice();
    },
    getStoreSimulationHost: function () {
      return ensureStoreSimulationHost();
    },
    setSimulationClock: function (opts) {
      simulationTestNowMs = opts && opts.nowMs != null ? Number(opts.nowMs) : null;
      simulationTestRng = opts && opts.rng ? opts.rng : null;
    },
    startStoreSimulation: function (mode) {
      startStoreSimulation(mode);
    },
    stopStoreSimulation: function (reason) {
      stopStoreSimulation(reason);
    },
    getSimulationSendCount: function () {
      return storeSimulationHost ? storeSimulationHost.getSendCount() : 0;
    },
    getTransport: function () {
      return transport;
    },
    connect: function () {
      return connect();
    },
    refreshStoreListFromCloud: function () {
      return refreshStoreListFromCloud();
    },
    getUniversalStoreHost: function () {
      return universalStoreHost;
    },
    setDevCommandHandler: function (fn) {
      if (!transport || !transport.cloudApi) {
        return false;
      }
      transport.cloudApi.devCommand = fn;
      return true;
    },
  };

  const bootMode = document.getElementById('fld-mode').value;
  if (bootMode === 'local') {
    pinLocalPocTargets();
  }
  if (bootMode === 'cloud') {
    pinCloudDeviceDefaults();
  }
  if (bootMode === 'local' || bootMode === 'cloud') {
    autoConnectPending = true;
    syncActionButtonStates();
    if (bootMode === 'cloud' && params.get('noCloudWarm') !== '1' && !storeAccessBlocked) {
      startCloudAuthWarm();
      syncActionButtonStates();
    }
    allowWarmTransportReuse = true;
    const skipAutoConnectForBlock =
      storeAccessBlocked && isUrlStoreParamBlocked() === false && !isCloudPendingStorePickBlock();
    if (skipAutoConnectForBlock) {
      autoConnectPending = false;
      syncActionButtonStates();
    } else {
    connect()
      .catch(function (e) {
        setConnectedState(false, '');
        pushLog({ summary: '自動連線失敗 ' + (e && e.message ? e.message : String(e)) });
      })
      .finally(function () {
        allowWarmTransportReuse = false;
        autoConnectPending = false;
        if (isUrlStoreParamBlocked()) {
          syncUniversalUrlStoreMenuLock();
        }
        syncActionButtonStates();
      });
    }
  }
  syncTransportRoute();
  syncConnectionPill();

  setInterval(function () {
    window.__controllerTelemetry.storeAccessBlocked = storeAccessBlocked;
    window.__controllerTelemetry.storeListFetchError = storeListFetchError;
  }, 500);
})();
