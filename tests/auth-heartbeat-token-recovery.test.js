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
    URLSearchParams,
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
    storage: storage,
    sandbox: sandbox,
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

test('refresh 401 does not pin session authStopped (regression guard)', async function () {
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
  const fetchImpl = makeFetchRouter([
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
  ]);

  const boot = bootCloudBootHarness({
    clock,
    fetchImpl: fetchImpl,
    storeId: 'zz-qa-store-a',
    seedStorage: function (storage) {
      seedStaleButFreshLocalSession(storage, 'zz-qa-store-a', clock.now(), 'k');
    },
  });
  const api = boot.sandbox.QMS.Transport.createCloudApi(
    { functionsBaseUrl: 'http://127.0.0.1:8787/fn/' },
    boot.session,
  );
  if (boot.sandbox.__forceReceiverAuthRecheck) {
    boot.sandbox.__forceReceiverAuthRecheck({ clearSession: false });
  }
  await flushPromises();

  const runtimeRef = {
    cloud: bootRuntimeWithAuth(clock, boot.session, api, boot.handleAuthFailure).cloud,
  };
  runtimeRef.cloud.start();

  await runtimeRef.cloud.sendHeartbeat();
  assert.equal(heartbeatPosts, 1);
  clock.advance(boot.lastReloginWaitMs());
  await flushPromises();
  await runtimeRef.cloud.sendHeartbeat();
  assert.ok(heartbeatPosts >= 2, 'expected successful heartbeat after re-login');
  assert.ok(devLoginCalls >= 1);
  assert.equal(boot.session.isAuthStopped(), false);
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

test('cloud-boot schedules capped relogin backoff from real handleAuthFailure', async function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  let devLoginCalls = 0;
  const fetchImpl = makeFetchRouter([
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
  ]);
  const boot = bootCloudBootHarness({
    clock,
    fetchImpl,
    storeId: 'zz-qa-store-a',
  });
  try {
    await boot.runEnsureIdToken();
  } catch (e) {
    /* expected */
  }
  await flushPromises();
  const attemptsBeforeSchedule = boot.session.getDevLoginAttemptsForTests();
  assert.ok(attemptsBeforeSchedule >= 1);
  const err503 = new Error('devLogin failed 503');
  err503.status = 503;
  boot.handleAuthFailure(err503);
  assert.equal(boot.isAuthHalted(), true);
  assert.ok(boot.lastReloginWaitMs() >= 1000);
  assert.ok(boot.lastReloginWaitMs() <= REL_LOGIN_CAP_MS);
  assert.equal(boot.hasReloginTimer(), true);
  assert.equal(boot.session.getDevLoginAttemptsForTests(), attemptsBeforeSchedule);
  clock.advance(boot.lastReloginWaitMs());
  await flushPromises();
  assert.ok(devLoginCalls >= 2);
});

test('cloud-boot limits rapid devLogin retries while backoff timer pending', async function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  let devLoginCalls = 0;
  const fetchImpl = makeFetchRouter([
    {
      match: (u) => u.indexOf('devLogin') >= 0,
      respond: async () => {
        devLoginCalls += 1;
        return {
          ok: false,
          status: 401,
          headers: { get: () => '' },
          text: async () => JSON.stringify({ code: 'invalid_token' }),
        };
      },
    },
  ]);
  const boot = bootCloudBootHarness({
    clock,
    fetchImpl,
    storeId: 'zz-qa-store-a',
  });
  boot.runEnsureIdToken();
  await flushPromises();
  boot.handleAuthFailure({ status: 401, message: 'login expired' });
  await flushPromises();
  clock.advance(0);
  await flushPromises();
  const callsAfterHalt = devLoginCalls;
  assert.equal(boot.isAuthHalted(), true);
  boot.runEnsureIdToken(false);
  await flushPromises();
  assert.equal(devLoginCalls, callsAfterHalt);
  clock.advance(500);
  boot.runEnsureIdToken(false);
  await flushPromises();
  assert.equal(devLoginCalls, callsAfterHalt);
});

test('cloud-boot relogin wait escalates toward 2 minute cap on repeated failures', async function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  const fetchImpl = makeFetchRouter([
    {
      match: (u) => u.indexOf('devLogin') >= 0,
      respond: async () => ({
        ok: false,
        status: 503,
        headers: { get: () => '' },
        text: async () => JSON.stringify({ code: 'upstream' }),
      }),
    },
  ]);
  const boot = bootCloudBootHarness({
    clock,
    fetchImpl,
    storeId: 'zz-qa-store-a',
  });
  boot.runEnsureIdToken();
  await flushPromises();
  const waitFirst = boot.lastReloginWaitMs();
  assert.ok(waitFirst >= 2000);
  assert.ok(waitFirst <= REL_LOGIN_CAP_MS);
  assert.equal(boot.hasReloginTimer(), true);
  clock.advance(waitFirst);
  await flushPromises();
  const waitSecond = boot.lastReloginWaitMs();
  assert.ok(waitSecond >= waitFirst);
  assert.ok(waitSecond <= REL_LOGIN_CAP_MS);
  assert.ok(boot.session.getDevLoginAttemptsForTests() >= 2);
});

test('cloud-boot keeps stored credentials on 503 and 429 schedule paths', async function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  const storeId = 'zz-qa-store-a';
  const key = authStorageKey(storeId, 'stb-01', 'k');
  const fetch503 = makeFetchRouter([
    {
      match: (u) => u.indexOf('devLogin') >= 0,
      respond: async () => ({
        ok: false,
        status: 503,
        headers: { get: () => '' },
        text: async () => JSON.stringify({ code: 'upstream' }),
      }),
    },
  ]);
  const boot503 = bootCloudBootHarness({
    clock,
    fetchImpl: fetch503,
    storeId,
    seedStorage: function (ls) {
      ls.setItem(
        key,
        JSON.stringify({
          idToken: 'keep-me',
          refreshToken: 'keep-refresh',
          expiresAtMs: clock.now() - 1000,
        }),
      );
    },
  });
  boot503.runEnsureIdToken();
  await flushPromises();
  assert.ok(boot503.sandbox.localStorage.getItem(key));
  const parsed = JSON.parse(boot503.sandbox.localStorage.getItem(key));
  assert.equal(parsed.refreshToken, 'keep-refresh');

  const fetch429 = makeFetchRouter([
    {
      match: (u) => u.indexOf('devLogin') >= 0,
      respond: async () => ({
        ok: false,
        status: 429,
        headers: { get: () => '' },
        text: async () => JSON.stringify({ code: 'rate_limited' }),
      }),
    },
  ]);
  const boot429 = bootCloudBootHarness({
    clock,
    fetchImpl: fetch429,
    storeId,
    seedStorage: function (ls) {
      ls.setItem(
        key,
        JSON.stringify({
          idToken: 'keep-me-429',
          refreshToken: 'keep-refresh-429',
          expiresAtMs: clock.now() - 1000,
        }),
      );
    },
  });
  boot429.handleAuthFailure({ status: 429, message: 'rate limited' });
  assert.ok(boot429.sandbox.localStorage.getItem(key));
});

test('cloud-boot schedules recovery after devLogin network error', async function () {
  const clock = makeFakeClock(Date.UTC(2026, 11, 27, 13, 32, 0));
  let devLoginCalls = 0;
  const fetchImpl = makeFetchRouter([
    {
      match: (u) => u.indexOf('devLogin') >= 0,
      respond: async () => {
        devLoginCalls += 1;
        throw new Error('network_down');
      },
    },
  ]);
  const boot = bootCloudBootHarness({
    clock,
    fetchImpl,
    storeId: 'zz-qa-store-a',
  });
  boot.runEnsureIdToken();
  await flushPromises();
  assert.equal(boot.isAuthHalted(), true);
  assert.equal(boot.hasReloginTimer(), true);
  assert.ok(boot.lastReloginWaitMs() >= 1000);
  assert.ok(devLoginCalls >= 1);
  clock.advance(boot.lastReloginWaitMs());
  await flushPromises();
  assert.ok(devLoginCalls >= 2);
});

test('re-login backoff delays increase by attempt up to 2 minute cap', function () {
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
  const d2 = session.getReloginBackoffDelayMs(2);
  const d5 = session.getReloginBackoffDelayMs(5);
  const d12 = session.getReloginBackoffDelayMs(12);
  assert.ok(d5 > d2);
  assert.equal(d12, REL_LOGIN_CAP_MS);
});

async function flushPromises() {
  for (let i = 0; i < 20; i += 1) {
    await new Promise(function (resolve) {
      setImmediate(resolve);
    });
  }
}

function bootCloudBootHarness(opts) {
  const clock = opts.clock;
  const storeId = opts.storeId || 'zz-qa-store-a';
  const stageEl = {
    id: 'rcv-stage',
    attrs: {},
    hidden: false,
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getAttribute(k) {
      return this.attrs[k] ?? null;
    },
    removeAttribute(k) {
      delete this.attrs[k];
    },
  };
  const sandbox = {
    URL,
    URLSearchParams,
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
    setInterval: function () {
      return 1;
    },
    clearInterval: function () {},
    console: { warn: function () {} },
    localStorage: {
      _data: {},
      getItem(k) {
        return this._data[k] ?? null;
      },
      setItem(k, v) {
        this._data[k] = String(v);
      },
      removeItem(k) {
        delete this._data[k];
      },
      key() {
        return null;
      },
    },
    location: {
      hostname: '127.0.0.1',
      protocol: 'http:',
      search:
        '?mode=cloud&store=' +
        encodeURIComponent(storeId) +
        '&device=stb-01&testAuthRecheckMs=500',
    },
    document: {
      readyState: 'complete',
      getElementById(id) {
        if (id === 'rcv-stage') {
          return stageEl;
        }
        if (id === 'rcv-setup-gate') {
          return { hidden: true, set hidden(v) {} };
        }
        if (id === 'rcv-cloud-status') {
          return { textContent: '' };
        }
        return null;
      },
      getElementsByTagName: function () {
        return [];
      },
      addEventListener: function () {},
    },
    fetch: opts.fetchImpl,
    receiverDemo: {},
    MILKSHA_FIREBASE_CONFIG: {
      projectId: 'zz-qa-project',
      functionsBaseUrl: 'http://127.0.0.1:8787/fn/',
      apiKey: 'k',
      identityToolkitBaseUrl: 'http://127.0.0.1/identity/v1',
      secureTokenBaseUrl: 'http://127.0.0.1/securetoken/v1',
      defaultCloudMode: true,
    },
    globalThis: {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const files = [
    'js/transport/cloud-settings.js',
    'js/transport/config-resolve.js',
    'js/transport/auth-session.js',
    'js/transport/cloud-api.js',
    'js/transport/create-transport.js',
  ];
  for (let i = 0; i < files.length; i += 1) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, files[i]), 'utf8'), sandbox);
  }

  if (opts.seedStorage) {
    opts.seedStorage(sandbox.localStorage);
  }

  let wiredSession = null;
  let wiredApi = null;
  sandbox.QMS.Transport.createTransport = function () {
    const session = sandbox.QMS.Transport.createAuthSession(sandbox.MILKSHA_FIREBASE_CONFIG, {
      storeId: storeId,
      role: 'device',
      deviceId: 'stb-01',
    });
    const api = sandbox.QMS.Transport.createCloudApi(sandbox.MILKSHA_FIREBASE_CONFIG, session);
    wiredSession = session;
    wiredApi = api;
    return {
      session: session,
      cloudApi: api,
      readBoard: async function () {
        return null;
      },
      readDevice: async function () {
        return null;
      },
    };
  };
  sandbox.QMS.Receiver = {
    bootReceiverCloud: function () {
      return {
        start: function () {},
        scheduleCloudResync: function () {
          return Promise.resolve();
        },
      };
    },
  };

  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/receiver/cloud-boot.js'), 'utf8'), sandbox);

  return {
    sandbox: sandbox,
    session: wiredSession,
    handleAuthFailure: function (err) {
      return sandbox.__receiverHandleAuthFailureForTests(err);
    },
    runEnsureIdToken: function (forceRetry) {
      if (forceRetry === false) {
        return sandbox.__receiverEnsureIdTokenNoForceForTests();
      }
      return sandbox.__receiverEnsureIdTokenForTests();
    },
    isAuthHalted: function () {
      return sandbox.__receiverIsAuthHaltedForTests();
    },
    lastReloginWaitMs: function () {
      return sandbox.__receiverLastReloginWaitMsForTests();
    },
    hasReloginTimer: function () {
      return sandbox.__receiverHasReloginTimerForTests();
    },
  };
}