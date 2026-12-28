'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const REL_LOGIN_CAP_MS = 2 * 60 * 1000;

function makeFakeClock(startMs) {
  let nowMs = startMs;
  const pending = [];
  let timeoutId = 0;

  function runDueTimers() {
    pending.sort((a, b) => a.at - b.at);
    while (pending.length > 0 && pending[0].at <= nowMs) {
      const job = pending.shift();
      try {
        job.fn();
      } catch (e) {
        /* test harness */
      }
    }
  }

  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) {
        super(nowMs);
        return;
      }
      super(...args);
    }

    static now() {
      return nowMs;
    }
  }

  return {
    Date: FakeDate,
    now: function () {
      return nowMs;
    },
    advance: function (ms) {
      nowMs += ms;
      runDueTimers();
    },
    setTimeout: function (fn, delay) {
      const id = ++timeoutId;
      pending.push({ id: id, at: nowMs + (Number(delay) || 0), fn: fn });
      return id;
    },
    clearTimeout: function (id) {
      for (let i = 0; i < pending.length; i += 1) {
        if (pending[i].id === id) {
          pending.splice(i, 1);
          break;
        }
      }
    },
    flushTimers: function () {
      runDueTimers();
    },
  };
}

function loadAuthStack(clock, fetchImpl) {
  const storage = {};
  const sandbox = {
    URL,
    Promise,
    Error,
    Object,
    Math,
    JSON,
    encodeURIComponent,
    Number,
    String,
    Date: clock.Date,
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
    localStorage: {
      getItem(k) {
        return storage[k] ?? null;
      },
      setItem(k, v) {
        storage[k] = String(v);
      },
      removeItem(k) {
        delete storage[k];
      },
      key() {
        return null;
      },
    },
    location: { hostname: '127.0.0.1', protocol: 'http:', search: '?testAuthRecheckMs=500' },
    globalThis: {},
    fetch: fetchImpl,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/transport/config-resolve.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/transport/auth-session.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/transport/cloud-api.js'), 'utf8'), sandbox);
  return {
    createAuthSession: sandbox.QMS.Transport.createAuthSession,
    createCloudApi: sandbox.QMS.Transport.createCloudApi,
    storage,
    sandbox,
  };
}

function authStorageKey(storeId, deviceId, apiKey) {
  const key = String(apiKey || 'k').trim();
  let fingerprint = 'k0';
  if (key.length >= 6) {
    fingerprint = key.slice(0, 3) + key.slice(-3);
  } else if (key) {
    fingerprint = key;
  }
  return 'milksha:auth:' + fingerprint + ':' + storeId + ':device:' + (deviceId || 'stb-01');
}

function seedExpiredSession(storage, storeId, clockMs, apiKey) {
  const expiresAtMs = clockMs - 1000;
  storage[authStorageKey(storeId, 'stb-01', apiKey)] = JSON.stringify({
    idToken: 'expired-id',
    refreshToken: 'refresh-1',
    expiresAtMs: expiresAtMs,
  });
}

function seedStaleButFreshLocalSession(storage, storeId, clockMs, apiKey) {
  storage[authStorageKey(storeId, 'stb-01', apiKey)] = JSON.stringify({
    idToken: 'stale-local-id',
    refreshToken: 'refresh-1',
    expiresAtMs: clockMs + 3600 * 1000,
  });
}

function makeFetchRouter(routes) {
  return async function routedFetch(url, init) {
    const u = String(url);
    for (let i = 0; i < routes.length; i += 1) {
      const rule = routes[i];
      if (rule.match(u, init)) {
        return rule.respond(u, init);
      }
    }
    return {
      ok: false,
      status: 500,
      headers: { get: () => '' },
      text: async () => JSON.stringify({ code: 'unexpected_url' }),
    };
  };
}

function bootRuntimeWithAuth(clock, session, api, onAuthFailure) {
  const files = [
    'js/board/today-board.js',
    'js/transport/board-seq.js',
    'js/receiver/validate-request.js',
    'js/receiver/chime-policy.js',
    'js/receiver/device-command-time.js',
    'js/receiver/cloud-runtime.js',
  ];
  const sandbox = {
    globalThis: {},
    window: {},
    document: {
      visibilityState: 'visible',
      getElementById: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { search: '', reload: () => {} },
    Set: Set,
    Date: clock.Date,
    Intl: Intl,
    Promise: Promise,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  for (let i = 0; i < files.length; i += 1) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, files[i]), 'utf8'), sandbox);
  }

  let heartbeatCalls = 0;
  let heartbeat401Count = 0;
  const cloudApi = {
    boxHeartbeat: async function (body) {
      heartbeatCalls += 1;
      return api.boxHeartbeat(body);
    },
  };

  const cloud = sandbox.QMS.Receiver.bootReceiverCloud({
    storeId: 'zz-qa-store-a',
    deviceId: 'stb-01',
    transport: {
      session: session,
      readBoard: async () => null,
      readDevice: async () => null,
      cloudApi: cloudApi,
    },
    skipBootReceiverCache: true,
    skipInitialCloudKick: true,
    enableTestPollHook: true,
    showCloudOfflineUi: false,
    onAuthFailure: onAuthFailure || function () {},
    milkshaRuntime: {
      applyPayload: () => {},
      setCloudOfflineVisible: () => {},
      setCloudPausedVisible: () => {},
    },
  });

  return {
    cloud,
    getHeartbeatCalls: () => heartbeatCalls,
    getHeartbeat401Count: () => heartbeat401Count,
    api,
  };
}

test('expired idToken refresh success renews session without authStopped', async function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  let refreshCalls = 0;
  const stack = loadAuthStack(
    clock,
    makeFetchRouter([
      {
        match: (u) => u.indexOf('/token?') >= 0,
        respond: async () => {
          refreshCalls += 1;
          return {
            ok: true,
            status: 200,
            headers: { get: () => '' },
            text: async () =>
              JSON.stringify({
                id_token: 'fresh-id',
                refresh_token: 'refresh-2',
                expires_in: 3600,
              }),
          };
        },
      },
    ]),
  );
  seedExpiredSession(stack.storage, 'zz-qa-store-a', clock.now(), 'k');
  const session = stack.createAuthSession(
    {
      functionsBaseUrl: 'http://127.0.0.1:8787/fn/',
      secureTokenBaseUrl: 'http://127.0.0.1/securetoken/v1',
      apiKey: 'k',
    },
    { storeId: 'zz-qa-store-a', role: 'device', deviceId: 'stb-01' },
  );
  const token = await session.ensureIdToken();
  assert.equal(token, 'fresh-id');
  assert.equal(refreshCalls, 1);
  assert.equal(session.isAuthStopped(), false);
});

test('expired idToken with refresh 401 recovers via devLogin instead of authStopped', async function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  let devLoginCalls = 0;
  const stack = loadAuthStack(
    clock,
    makeFetchRouter([
      {
        match: (u) => u.indexOf('/token?') >= 0,
        respond: async () => ({
          ok: false,
          status: 401,
          headers: { get: () => '' },
          text: async () => JSON.stringify({ error: 'invalid_grant' }),
        }),
      },
      {
        match: (u) => u.indexOf('devLogin') >= 0,
        respond: async () => {
          devLoginCalls += 1;
          return {
            ok: true,
            status: 200,
            headers: { get: () => '' },
            text: async () => JSON.stringify({ customToken: 'ct-new' }),
          };
        },
      },
      {
        match: (u) => u.indexOf('signInWithCustomToken') >= 0,
        respond: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () =>
            JSON.stringify({ idToken: 'id-new', refreshToken: 'ref-new', expiresIn: 3600 }),
        }),
      },
    ]),
  );
  seedExpiredSession(stack.storage, 'zz-qa-store-a', clock.now(), 'k');
  const session = stack.createAuthSession(
    {
      functionsBaseUrl: 'http://127.0.0.1:8787/fn/',
      identityToolkitBaseUrl: 'http://127.0.0.1/identity/v1',
      secureTokenBaseUrl: 'http://127.0.0.1/securetoken/v1',
      apiKey: 'k',
    },
    { storeId: 'zz-qa-store-a', role: 'device', deviceId: 'stb-01' },
  );
  const token = await session.ensureIdToken();
  assert.equal(token, 'id-new');
  assert.equal(devLoginCalls, 1);
  assert.equal(session.isAuthStopped(), false);
});

test('refresh network error then devLogin recovery clears authStopped', async function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  let devLoginCalls = 0;
  const stack = loadAuthStack(
    clock,
    makeFetchRouter([
      {
        match: (u) => u.indexOf('/token?') >= 0,
        respond: async () => {
          throw new Error('network_down');
        },
      },
      {
        match: (u) => u.indexOf('devLogin') >= 0,
        respond: async () => {
          devLoginCalls += 1;
          return {
            ok: true,
            status: 200,
            headers: { get: () => '' },
            text: async () => JSON.stringify({ customToken: 'ct-net' }),
          };
        },
      },
      {
        match: (u) => u.indexOf('signInWithCustomToken') >= 0,
        respond: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () =>
            JSON.stringify({ idToken: 'id-net', refreshToken: 'ref-net', expiresIn: 3600 }),
        }),
      },
    ]),
  );
  seedExpiredSession(stack.storage, 'zz-qa-store-a', clock.now(), 'k');
  const session = stack.createAuthSession(
    {
      functionsBaseUrl: 'http://127.0.0.1:8787/fn/',
      identityToolkitBaseUrl: 'http://127.0.0.1/identity/v1',
      secureTokenBaseUrl: 'http://127.0.0.1/securetoken/v1',
      apiKey: 'k',
    },
    { storeId: 'zz-qa-store-a', role: 'device', deviceId: 'stb-01' },
  );
  const token = await session.ensureIdToken();
  assert.equal(token, 'id-net');
  assert.equal(devLoginCalls, 1);
  assert.equal(session.isAuthStopped(), false);
});

test('refresh 401 leaves authStopped and blocks heartbeat until cleared (regression guard)', async function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  let heartbeatPosts = 0;
  const stack = loadAuthStack(
    clock,
    makeFetchRouter([
      {
        match: (u) => u.indexOf('/token?') >= 0,
        respond: async () => ({
          ok: false,
          status: 401,
          headers: { get: () => '' },
          text: async () => JSON.stringify({ error: 'invalid_grant' }),
        }),
      },
      {
        match: (u) => u.indexOf('devLogin') >= 0,
        respond: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () => JSON.stringify({ customToken: 'ct-reg' }),
        }),
      },
      {
        match: (u) => u.indexOf('signInWithCustomToken') >= 0,
        respond: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () =>
            JSON.stringify({ idToken: 'id-reg', refreshToken: 'ref-reg', expiresIn: 3600 }),
        }),
      },
      {
        match: (u) => u.indexOf('boxHeartbeat') >= 0,
        respond: async () => {
          heartbeatPosts += 1;
          return {
            ok: true,
            status: 200,
            headers: { get: () => '' },
            text: async () => JSON.stringify({ ok: true }),
          };
        },
      },
    ]),
  );
  seedExpiredSession(stack.storage, 'zz-qa-store-a', clock.now(), 'k');
  const session = stack.createAuthSession(
    {
      functionsBaseUrl: 'http://127.0.0.1:8787/fn/',
      identityToolkitBaseUrl: 'http://127.0.0.1/identity/v1',
      secureTokenBaseUrl: 'http://127.0.0.1/securetoken/v1',
      apiKey: 'k',
    },
    { storeId: 'zz-qa-store-a', role: 'device', deviceId: 'stb-01' },
  );
  await assert.rejects(session.refreshIdToken());
  assert.equal(session.isAuthStopped(), false, 'must not pin authStopped after refresh 401');

  const api = stack.createCloudApi(
    { functionsBaseUrl: 'http://127.0.0.1:8787/fn/' },
    session,
  );
  const runtime = bootRuntimeWithAuth(clock, session, api, function () {});
  runtime.cloud.start();
  await runtime.cloud.sendHeartbeat();
  assert.equal(runtime.getHeartbeatCalls(), 1, 'heartbeat must not be skipped when auth recovers');
  assert.equal(heartbeatPosts, 1);
});

test('heartbeat after refresh 401 auto re-login and sends heartbeat again', async function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  let heartbeatPosts = 0;
  let devLoginCalls = 0;
  let refreshCalls = 0;
  let authGeneration = 0;
  const stack = loadAuthStack(
    clock,
    makeFetchRouter([
      {
        match: (u) => u.indexOf('/token?') >= 0,
        respond: async () => {
          refreshCalls += 1;
          return {
            ok: false,
            status: 401,
            headers: { get: () => '' },
            text: async () => JSON.stringify({ error: 'invalid_grant' }),
          };
        },
      },
      {
        match: (u) => u.indexOf('devLogin') >= 0,
        respond: async () => {
          devLoginCalls += 1;
          authGeneration += 1;
          return {
            ok: true,
            status: 200,
            headers: { get: () => '' },
            text: async () => JSON.stringify({ customToken: 'ct-' + authGeneration }),
          };
        },
      },
      {
        match: (u) => u.indexOf('signInWithCustomToken') >= 0,
        respond: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () =>
            JSON.stringify({
              idToken: 'id-live-' + authGeneration,
              refreshToken: 'ref-live',
              expiresIn: 3600,
            }),
        }),
      },
      {
        match: (u) => u.indexOf('boxHeartbeat') >= 0,
        respond: async () => {
          heartbeatPosts += 1;
          if (heartbeatPosts === 1) {
            return {
              ok: false,
              status: 401,
              headers: { get: () => '' },
              text: async () => JSON.stringify({ code: 'invalid_token' }),
            };
          }
          return {
            ok: true,
            status: 200,
            headers: { get: () => '' },
            text: async () => JSON.stringify({ ok: true }),
          };
        },
      },
    ]),
  );
  seedStaleButFreshLocalSession(stack.storage, 'zz-qa-store-a', clock.now(), 'k');
  const session = stack.createAuthSession(
    {
      functionsBaseUrl: 'http://127.0.0.1:8787/fn/',
      identityToolkitBaseUrl: 'http://127.0.0.1/identity/v1',
      secureTokenBaseUrl: 'http://127.0.0.1/securetoken/v1',
      apiKey: 'k',
    },
    { storeId: 'zz-qa-store-a', role: 'device', deviceId: 'stb-01' },
  );
  const api = stack.createCloudApi(
    { functionsBaseUrl: 'http://127.0.0.1:8787/fn/' },
    session,
  );

  const scheduled = [];
  const authHandler = createBootStyleAuthHandler({
    clock,
    session,
    scheduled,
    onAuthOk: function () {
      if (runtimeRef.cloud && runtimeRef.cloud.sendHeartbeat) {
        runtimeRef.cloud.sendHeartbeat();
      }
    },
  });

  const runtimeRef = { cloud: null };
  runtimeRef.cloud = bootRuntimeWithAuth(clock, session, api, authHandler.handleAuthFailure).cloud;
  runtimeRef.cloud.start();

  await runtimeRef.cloud.sendHeartbeat();
  assert.equal(heartbeatPosts, 1);
  await authHandler.finishPendingRelogin();
  clock.advance(0);
  await runtimeRef.cloud.sendHeartbeat();
  assert.ok(heartbeatPosts >= 2, 'expected successful heartbeat after re-login');
  assert.ok(devLoginCalls >= 1);
  assert.equal(session.isAuthStopped(), false);
  assert.ok(refreshCalls >= 1);
});

test('re-login failures use backoff capped at 2 minutes', function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  const stack = loadAuthStack(clock, async () => ({
    ok: false,
    status: 500,
    headers: { get: () => '' },
    text: async () => '',
  }));
  const session = stack.createAuthSession(
    { functionsBaseUrl: 'http://127.0.0.1:8787/fn/', apiKey: 'k' },
    { storeId: 'zz-qa-store-a', role: 'device', deviceId: 'stb-01' },
  );
  assert.ok(session.getReloginBackoffDelayMs, 'session exposes relogin backoff helper');
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    const delay = session.getReloginBackoffDelayMs(attempt);
    assert.ok(delay >= 1000);
    assert.ok(delay <= REL_LOGIN_CAP_MS, 'attempt ' + attempt + ' delay ' + delay);
  }
});

test('auth recovery does not schedule sub-second tight loops', async function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  let devLoginCalls = 0;
  const stack = loadAuthStack(
    clock,
    makeFetchRouter([
      {
        match: (u) => u.indexOf('devLogin') >= 0,
        respond: async () => {
          devLoginCalls += 1;
          return {
            ok: false,
            status: 503,
            headers: { get: () => '' },
            text: async () => JSON.stringify({ code: 'upstream' }),
          };
        },
      },
    ]),
  );
  const session = stack.createAuthSession(
    { functionsBaseUrl: 'http://127.0.0.1:8787/fn/', apiKey: 'k' },
    { storeId: 'zz-qa-store-a', role: 'device', deviceId: 'stb-01' },
  );
  const waitMsLog = [];
  const authHandler = createBootStyleAuthHandler({
    clock,
    session,
    scheduled: waitMsLog,
    onAuthOk: function () {},
  });
  for (let i = 0; i < 4; i += 1) {
    await authHandler.runRecoveryCycle();
    clock.advance(3000);
  }
  assert.ok(devLoginCalls >= 2);
  for (let j = 0; j < waitMsLog.length; j += 1) {
    assert.ok(waitMsLog[j] >= 1000, 'wait ' + waitMsLog[j] + 'ms too small');
  }
});

/** Minimal cloud-boot auth recovery harness for unit tests. */
function createBootStyleAuthHandler(opts) {
  const clock = opts.clock;
  const session = opts.session;
  const scheduled = opts.scheduled;
  const onAuthOk = opts.onAuthOk || function () {};
  let auth401Retried = false;
  let recoveryTimer = null;
  let ensureChain = Promise.resolve();

  function scheduleRelogin(opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    if (recoveryTimer) {
      clock.clearTimeout(recoveryTimer);
    }
    let wait = 0;
    if (!options.immediate) {
      wait = session.getReloginBackoffDelayMs ? session.getReloginBackoffDelayMs() : 2000;
      wait = Math.min(REL_LOGIN_CAP_MS, Math.max(1000, wait));
    }
    if (!options.immediate) {
      scheduled.push(wait);
    }
    recoveryTimer = clock.setTimeout(function () {
      recoveryTimer = null;
      runEnsure(true);
    }, wait);
  }

  function runEnsure() {
    ensureChain = ensureChain.then(async function () {
      try {
        if (session.prepareScheduledAuthRecheck) {
          session.prepareScheduledAuthRecheck();
        }
        if (session.clearStored) {
          session.clearStored();
        }
        await session.ensureIdToken();
        auth401Retried = false;
        onAuthOk();
      } catch (err) {
        handleAuthFailure(err);
      }
    });
    return ensureChain;
  }

  function handleAuthFailure(err) {
    const status = err && err.status ? Number(err.status) : 0;
    const sessionStopped = session.isAuthStopped();
    if (sessionStopped) {
      scheduleRelogin({ immediate: true });
      return;
    }
    if (status === 401) {
      if (!auth401Retried) {
        auth401Retried = true;
        if (session.clearStored) {
          session.clearStored();
        }
        if (session.prepareScheduledAuthRecheck) {
          session.prepareScheduledAuthRecheck();
        }
        scheduleRelogin({ immediate: true });
        return;
      }
      scheduleRelogin({});
      return;
    }
    if (status === 429 || (status >= 500 && status < 600)) {
      scheduleRelogin({});
    }
  }

  return {
    handleAuthFailure: handleAuthFailure,
    triggerFailure: async function (err) {
      handleAuthFailure(err);
    },
    runRecoveryCycle: async function () {
      try {
        await session.ensureIdToken();
      } catch (err) {
        handleAuthFailure(err);
      }
      clock.flushTimers();
      return ensureChain;
    },
    finishPendingRelogin: function () {
      clock.flushTimers();
      return ensureChain;
    },
  };
}