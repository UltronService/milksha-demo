/**
 * devLogin → custom token → idToken / refreshToken
 */
(function (root) {
  'use strict';

  const QMS = (root.QMS = root.QMS || {});
  QMS.Transport = QMS.Transport || {};

  const STORAGE_PREFIX = 'milksha:auth:';

  const DEVLOGIN_PEER_LOCK_PREFIX = 'milksha:auth:devlogin-peer:';
  const DEVLOGIN_PEER_TTL_MS = 20000;

  function devLoginPeerLockKey(config, creds) {
    const apiKey = String(config && config.apiKey ? config.apiKey : '').trim();
    let fingerprint = 'none';
    if (apiKey.length >= 8) {
      fingerprint = apiKey.slice(-8);
    } else if (apiKey) {
      fingerprint = apiKey;
    }
    const storeId = String(creds && creds.storeId != null ? creds.storeId : '');
    const role = String(creds && creds.role != null ? creds.role : '');
    const deviceId = String(creds && creds.deviceId != null ? creds.deviceId : '');
    return DEVLOGIN_PEER_LOCK_PREFIX + fingerprint + ':' + storeId + ':' + role + ':' + deviceId;
  }

  function sleepMs(ms) {
    return new Promise(function (resolve) {
      root.setTimeout(resolve, ms);
    });
  }

  function clearDeniedTestAuthKeys(storage, activeStoreId) {
    const active = String(activeStoreId || '').trim();
    const store = storage || root.localStorage;
    if (!store || !store.key || !active || active.indexOf('zz-deny-') === 0) {
      return;
    }
    const remove = [];
    try {
      for (let i = 0; ; i += 1) {
        const key = store.key(i);
        if (!key) {
          break;
        }
        if (key.indexOf(STORAGE_PREFIX) === 0 && key.indexOf(':zz-deny-') >= 0) {
          remove.push(key);
        }
      }
      for (let j = 0; j < remove.length; j += 1) {
        store.removeItem(remove[j]);
      }
    } catch (e) {
      /* ignore */
    }
  }

  function scrubStaleDevLoginPeerLocks(storage) {
    const store = storage || root.localStorage;
    if (!store || !store.key) {
      return;
    }
    const now = Date.now();
    const remove = [];
    try {
      for (let i = 0; ; i += 1) {
        const key = store.key(i);
        if (!key) {
          break;
        }
        if (key.indexOf(DEVLOGIN_PEER_LOCK_PREFIX) !== 0) {
          continue;
        }
        let stale = true;
        try {
          const raw = store.getItem(key);
          const parsed = raw ? JSON.parse(raw) : null;
          if (parsed && parsed.at && now - Number(parsed.at) < DEVLOGIN_PEER_TTL_MS) {
            stale = false;
          }
        } catch (e) {
          stale = true;
        }
        if (stale) {
          remove.push(key);
        }
      }
      for (let j = 0; j < remove.length; j += 1) {
        store.removeItem(remove[j]);
      }
    } catch (e) {
      /* ignore */
    }
  }

  async function withDevLoginPeerLock(config, creds, run) {
    const store = root.localStorage;
    if (!store) {
      return run();
    }
    const key = devLoginPeerLockKey(config, creds);
    const owner = String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8);
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      let raw = null;
      try {
        raw = store.getItem(key);
      } catch (e) {
        return run();
      }
      if (!raw) {
        try {
          store.setItem(key, JSON.stringify({ owner: owner, at: Date.now() }));
          break;
        } catch (e) {
          return run();
        }
      }
      let held = false;
      try {
        const parsed = JSON.parse(raw);
        held = parsed && parsed.at && Date.now() - Number(parsed.at) < DEVLOGIN_PEER_TTL_MS;
      } catch (e) {
        held = false;
      }
      if (!held) {
        try {
          store.setItem(key, JSON.stringify({ owner: owner, at: Date.now() }));
          break;
        } catch (e) {
          return run();
        }
      }
      await sleepMs(120);
    }
    try {
      return await run();
    } finally {
      try {
        const raw = store.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.owner === owner) {
            store.removeItem(key);
          }
        }
      } catch (e) {
        /* ignore */
      }
    }
  }

  function pushAuthTimeline(kind) {
    try {
      const tl = root.__rcvMatrixTimeline;
      if (Array.isArray(tl)) {
        tl.push({ ts: Date.now(), kind: kind });
      }
    } catch (e) {
      /* ignore */
    }
  }

  function authStorageKey(config, creds) {
    const apiKey = String(config && config.apiKey ? config.apiKey : '').trim();
    let fingerprint = 'k0';
    if (apiKey.length >= 6) {
      fingerprint = apiKey.slice(0, 3) + apiKey.slice(-3);
    } else if (apiKey) {
      fingerprint = apiKey;
    }
    return (
      STORAGE_PREFIX +
      fingerprint +
      ':' +
      creds.storeId +
      ':' +
      creds.role +
      ':' +
      (creds.deviceId || 'ctrl')
    );
  }

  function isDevHttpAllowed() {
    if (QMS.Transport.isDevEndpointOverrideAllowed) {
      return QMS.Transport.isDevEndpointOverrideAllowed();
    }
    try {
      const host = root.location && root.location.hostname;
      return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    } catch (e) {
      return false;
    }
  }

  function isSecureTargetUrl(urlStr) {
    try {
      const u = new URL(String(urlStr || ''));
      if (u.protocol === 'https:') {
        return true;
      }
      const host = u.hostname;
      return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    } catch (e) {
      return false;
    }
  }

  function assertSecureTargetUrl(urlStr) {
    if (isSecureTargetUrl(urlStr)) {
      return;
    }
    const err = new Error('cloud auth requires https target');
    err.status = 400;
    err.response = { code: 'insecure_transport', message: 'cloud auth requires https target' };
    throw err;
  }

  function authHttpError(res, json, fallbackMessage) {
    const err = new Error(fallbackMessage || 'auth failed ' + res.status);
    err.status = res.status;
    err.response =
      json && typeof json === 'object'
        ? json
        : { code: 'auth_failed', message: fallbackMessage || 'auth failed' };
    return err;
  }

  /**
   * @param {object} config
   * @param {object} creds
   */
  function createAuthSession(config, creds) {
    const onAuthSuccess = creds.onAuthSuccess;
    const storage = creds.storage || root.localStorage;
    scrubStaleDevLoginPeerLocks(storage);
    clearDeniedTestAuthKeys(storage, creds.storeId);
    const storageKey = authStorageKey(config, creds);

    let idToken = '';
    let refreshToken = '';
    let expiresAtMs = 0;
    let authStopped = false;
    let accessDenied403 = false;
    let devLoginAttempts = 0;
    /** UTC ms from HTTP Date on first cloud response (not device clock). */
    let bootServerTimeMs = 0;
    /** @type {Promise<string> | null} */
    let devLoginInFlight = null;
    /** @type {Promise<string> | null} */
    let ensureIdTokenInFlight = null;
    let devLoginBlockedUntilMs = 0;

    function loadStored() {
      try {
        const raw = storage.getItem(storageKey);
        if (!raw) {
          return;
        }
        const parsed = JSON.parse(raw);
        idToken = parsed.idToken || '';
        refreshToken = parsed.refreshToken || '';
        expiresAtMs = parsed.expiresAtMs || 0;
      } catch (e) {
        /* ignore */
      }
    }

    function persist() {
      try {
        storage.setItem(
          storageKey,
          JSON.stringify({ idToken: idToken, refreshToken: refreshToken, expiresAtMs: expiresAtMs }),
        );
      } catch (e) {
        /* ignore */
      }
    }

    function clearStored() {
      idToken = '';
      refreshToken = '';
      expiresAtMs = 0;
      try {
        storage.removeItem(storageKey);
      } catch (e) {
        /* ignore */
      }
    }

    loadStored();

    function functionsUrl(name) {
      const base = config.functionsBaseUrl || '';
      return base.replace(/\/?$/, '/') + name;
    }

    function captureBootServerTimeFromResponse(res) {
      if (bootServerTimeMs > 0) {
        return;
      }
      if (!res || !res.headers || !res.headers.get) {
        return;
      }
      try {
        const raw = res.headers.get('date') || res.headers.get('Date') || '';
        if (!raw) {
          return;
        }
        const parsed = Date.parse(String(raw));
        if (!Number.isFinite(parsed)) {
          return;
        }
        bootServerTimeMs = parsed;
      } catch (e) {
        /* ignore */
      }
    }

    function noteBootServerTimeFromResponse(res) {
      captureBootServerTimeFromResponse(res);
    }

    function throwIfAuthStopped() {
      if (!authStopped) {
        return;
      }
      const err = new Error('auth stopped');
      err.status = 401;
      err.response = { code: 'auth_stopped', message: 'auth stopped' };
      throw err;
    }

    function devLoginBackoffMs() {
      const attempt = Math.max(1, devLoginAttempts);
      const base = 2000;
      const cap = 5 * 60 * 1000;
      return Math.min(cap, base * Math.pow(2, Math.min(attempt - 1, 8)));
    }

    function reloginBackoffMs(attemptOverride) {
      const attempt =
        Number.isFinite(attemptOverride) && attemptOverride > 0
          ? Math.floor(attemptOverride)
          : Math.max(1, devLoginAttempts);
      const base = 2000;
      const cap = 2 * 60 * 1000;
      return Math.min(cap, base * Math.pow(2, Math.min(attempt - 1, 6)));
    }

    function markUploadHaltedFrom403(err) {
      const status = err && err.status ? Number(err.status) : 0;
      if (status !== 403) {
        return;
      }
      const response = err && err.response ? err.response : null;
      const code = response && response.code != null ? String(response.code) : '';
      if (
        code === 'store_not_allowed' ||
        code === 'forbidden' ||
        code === 'upload_halted' ||
        !code
      ) {
        accessDenied403 = true;
        devLoginBlockedUntilMs = Date.now() + devLoginBackoffMs();
      }
    }

    function noteDevLoginFailure(status) {
      if (status === 403) {
        accessDenied403 = true;
        devLoginBlockedUntilMs = Date.now() + devLoginBackoffMs();
        return;
      }
      if (status === 401) {
        return;
      }
      const delayMs = status === 403 ? devLoginBackoffMs() : reloginBackoffMs();
      devLoginBlockedUntilMs = Date.now() + delayMs;
    }

    async function devLoginOnce() {
      return withDevLoginPeerLock(config, creds, async function () {
        throwIfAuthStopped();
        try {
          const loginUrl = functionsUrl('devLogin');
          assertSecureTargetUrl(loginUrl);
          const body = {
            storeId: creds.storeId,
            role: creds.role,
            deviceId: creds.deviceId || 'controller-web',
          };
          const res = await fetch(loginUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const text = await res.text();
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch (e) {
            json = null;
          }
          if (!res.ok) {
            devLoginAttempts += 1;
            noteDevLoginFailure(res.status);
            if (res.status === 401 && devLoginAttempts >= 2) {
              authStopped = true;
            }
            throw authHttpError(res, json, 'devLogin failed ' + res.status);
          }
          devLoginAttempts = 0;
          authStopped = false;
          accessDenied403 = false;
          captureBootServerTimeFromResponse(res);
          if (!json || !json.customToken) {
            const err = new Error('devLogin missing customToken');
            err.status = res.status || 500;
            err.response = json || { code: 'invalid_response', message: 'devLogin missing customToken' };
            throw err;
          }
          return json.customToken;
        } catch (e) {
          if (e && Number(e.status) > 0) {
            throw e;
          }
          devLoginAttempts += 1;
          noteDevLoginFailure(0);
          const err = e instanceof Error ? e : new Error(String(e));
          err.status = 0;
          throw err;
        }
      });
    }

    async function devLogin() {
      if (devLoginInFlight) {
        return devLoginInFlight;
      }
      devLoginInFlight = devLoginOnce().finally(function () {
        devLoginInFlight = null;
      });
      return devLoginInFlight;
    }

    async function signInWithCustomToken(customToken) {
      const url =
        (config.identityToolkitBaseUrl || '').replace(/\/?$/, '') +
        '/accounts:signInWithCustomToken?key=' +
        encodeURIComponent(config.apiKey || '');
      assertSecureTargetUrl(url);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: customToken, returnSecureToken: true }),
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch (e) {
        json = null;
      }
      if (!res.ok) {
        if (res.status === 400 || res.status === 401) {
          clearStored();
          devLoginAttempts += 1;
          noteDevLoginFailure(res.status);
        }
        throw authHttpError(res, json, 'signInWithCustomToken failed ' + res.status);
      }
      captureBootServerTimeFromResponse(res);
      idToken = json.idToken || '';
      refreshToken = json.refreshToken || '';
      const expiresIn = Number(json.expiresIn || 3600);
      expiresAtMs = Date.now() + expiresIn * 1000 - 60000;
      persist();
      devLoginAttempts = 0;
      authStopped = false;
      accessDenied403 = false;
      const bridge = QMS.Transport.FirebaseSdkBridge;
      if (bridge && bridge.syncCustomToken) {
        try {
          await bridge.syncCustomToken(customToken, config);
        } catch (syncErr) {
          /* ignore — REST session still valid; realtime may fall back to polling */
        }
      }
      pushAuthTimeline('devlogin_complete');
      if (onAuthSuccess) {
        onAuthSuccess();
      }
      return idToken;
    }

    async function refreshIdToken() {
      if (!refreshToken) {
        const err = new Error('no refresh token');
        err.status = 401;
        err.response = { code: 'no_refresh_token', message: 'no refresh token' };
        throw err;
      }
      const url =
        (config.secureTokenBaseUrl || 'https://securetoken.googleapis.com/v1').replace(/\/?$/, '') +
        '/token?key=' +
        encodeURIComponent(config.apiKey || '');
      assertSecureTargetUrl(url);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body:
          'grant_type=refresh_token&refresh_token=' + encodeURIComponent(refreshToken),
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch (e) {
        json = null;
      }
      if (!res.ok) {
        if (res.status === 401) {
          clearStored();
          authStopped = false;
        }
        throw authHttpError(res, json, 'token refresh failed ' + res.status);
      }
      devLoginAttempts = 0;
      authStopped = false;
      accessDenied403 = false;
      captureBootServerTimeFromResponse(res);
      idToken = json.id_token || json.idToken || '';
      refreshToken = json.refresh_token || json.refreshToken || refreshToken;
      const expiresIn = Number(json.expires_in || json.expiresIn || 3600);
      expiresAtMs = Date.now() + expiresIn * 1000 - 60000;
      persist();
      return idToken;
    }

    async function ensureIdTokenInner() {
      throwIfAuthStopped();
      loadStored();
      if (expiresAtMs > 0 && Date.now() >= expiresAtMs) {
        idToken = '';
      }
      if (accessDenied403) {
        const err = new Error('upload halted after 403');
        err.status = 403;
        err.response = { code: 'upload_halted', message: 'upload halted after 403' };
        throw err;
      }
      if (idToken && Date.now() < expiresAtMs) {
        pushAuthTimeline('auth_cached_token');
        return idToken;
      }
      if (refreshToken) {
        try {
          return await refreshIdToken();
        } catch (e) {
          if (e && Number(e.status) === 401) {
            clearStored();
            authStopped = false;
          } else {
            /* fall through to devLogin on transient refresh errors */
          }
        }
      }
      if (Date.now() < devLoginBlockedUntilMs) {
        const err = new Error('devLogin backoff');
        err.status = 429;
        err.response = { code: 'dev_login_backoff', message: 'devLogin backoff' };
        throw err;
      }
      const custom = await devLogin();
      return signInWithCustomToken(custom);
    }

    async function ensureIdToken() {
      if (ensureIdTokenInFlight) {
        return ensureIdTokenInFlight;
      }
      ensureIdTokenInFlight = ensureIdTokenInner().finally(function () {
        ensureIdTokenInFlight = null;
      });
      return ensureIdTokenInFlight;
    }

    async function authHeaders() {
      const token = await ensureIdToken();
      return { Authorization: 'Bearer ' + token };
    }

    return {
      ensureIdToken: ensureIdToken,
      authHeaders: authHeaders,
      refreshIdToken: refreshIdToken,
      devLogin: devLogin,
      signInWithCustomToken: signInWithCustomToken,
      clearStored: clearStored,
      resetAuthRetryState: function () {
        authStopped = false;
        devLoginAttempts = 0;
        devLoginBlockedUntilMs = 0;
      },
      prepareScheduledAuthRecheck: function () {
        accessDenied403 = false;
        authStopped = false;
        devLoginAttempts = 0;
        devLoginBlockedUntilMs = 0;
      },
      clearAuthStoppedForRetry: function () {
        authStopped = false;
      },
      getDevLoginAttemptsForTests: function () {
        return devLoginAttempts;
      },
      getDevLoginBlockedUntilMs: function () {
        return devLoginBlockedUntilMs;
      },
      isAuthStopped: function () {
        return authStopped;
      },
      getIdToken: function () {
        return idToken;
      },
      getBootServerTimeMs: function () {
        return bootServerTimeMs;
      },
      noteBootServerTimeFromResponse: noteBootServerTimeFromResponse,
      isUploadHalted: function () {
        return accessDenied403;
      },
      clearUploadHalt: function () {
        accessDenied403 = false;
      },
      markUploadHaltedFrom403: markUploadHaltedFrom403,
      getReloginBackoffDelayMs: function (attemptOverride) {
        return reloginBackoffMs(attemptOverride);
      },
    };
  }

  QMS.Transport.createAuthSession = createAuthSession;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : global);
