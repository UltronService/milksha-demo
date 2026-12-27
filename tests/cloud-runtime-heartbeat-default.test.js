'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const DEFAULT_HEARTBEAT_MS = 120000;
const WATCHDOG_BACKOFF_CAP_MS = 15000;

async function flushAsyncWork(rounds) {
  const n = rounds || 30;
  for (let i = 0; i < n; i += 1) {
    await new Promise(function (resolve) {
      setImmediate(resolve);
    });
  }
}

function bootDefaultHarness(options) {
  const storage = {};
  let heartbeatCalls = 0;
  const sandbox = {
    globalThis: {},
    window: {},
    document: {
      visibilityState: 'visible',
      getElementById: function () {
        return null;
      },
      addEventListener: function () {},
      removeEventListener: function () {},
    },
    localStorage: storage,
    location: { search: '', reload: function () {} },
    Set: Set,
    Date: Date,
    Intl: Intl,
    Promise: Promise,
    setInterval: setInterval,
    clearInterval: clearInterval,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    addEventListener: function () {},
    removeEventListener: function () {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const files = [
    'js/board/today-board.js',
    'js/transport/board-seq.js',
    'js/receiver/validate-request.js',
    'js/receiver/chime-policy.js',
    'js/receiver/device-command-time.js',
    'js/receiver/cloud-runtime.js',
  ];
  for (let i = 0; i < files.length; i += 1) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, files[i]), 'utf8'), sandbox);
  }

  const transport = {
    session: {
      ensureIdToken: async function () {
        return 'tok';
      },
      isAuthStopped: function () {
        return false;
      },
      isUploadHalted: function () {
        return false;
      },
    },
    readBoard: async function () {
      return {
        data: {
          storeId: 'zz-qa-store-a',
          businessDate: '2026-10-15',
          seq: 1,
          updatedAt: '2026-10-15T08:00:00.000Z',
          source: 'A',
          tickets: [{ no: '2701', status: 'ready', updatedAt: '2026-10-15T08:00:00.000Z' }],
        },
        updateTime: '2026-10-15T08:00:00.000Z',
        httpDate: '',
        httpDateReadable: false,
      };
    },
    readDevice: async function () {
      return null;
    },
    cloudApi: {
      boxHeartbeat: async function () {
        heartbeatCalls += 1;
        return { ok: true };
      },
    },
  };

  const cloud = sandbox.QMS.Receiver.bootReceiverCloud({
    storeId: 'zz-qa-store-a',
    deviceId: 'stb-01',
    transport: transport,
    skipBootReceiverCache: true,
    skipInitialCloudKick: options && options.skipInitialCloudKick === true,
    enableTestPollHook: true,
    showCloudOfflineUi: true,
    milkshaRuntime: {
      applyPayload: function () {},
      setCloudOfflineVisible: function () {},
      setCloudPausedVisible: function () {},
    },
  });

  return {
    cloud: cloud,
    getHeartbeatCalls: function () {
      return heartbeatCalls;
    },
  };
}

test('default effectiveHeartbeatIntervalMs is 120000 when option omitted', function () {
  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  assert.equal(h.cloud.getEffectiveHeartbeatIntervalMsForTests(), DEFAULT_HEARTBEAT_MS);
});

test('boot kick sends multiple immediate heartbeats within 3s at 120000 default', async function () {
  const h = bootDefaultHarness({ skipInitialCloudKick: false });
  h.cloud.start();
  try {
    await flushAsyncWork(40);
    await new Promise(function (resolve) {
      setTimeout(resolve, 2600);
    });
    await flushAsyncWork(40);

    assert.ok(
      h.getHeartbeatCalls() >= 3,
      'expected boot/auth burst heartbeats not throttled, got ' + h.getHeartbeatCalls(),
    );
  } finally {
    h.cloud.destroy();
  }
});

test('heartbeatEverySec maps 120000 ms default to 120 second cadence', function () {
  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  assert.equal(h.cloud.getHeartbeatEverySecForTests(), 120);
});

test('offline watchdog backoff caps at 15000 ms with 120000 heartbeat default', function () {
  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  assert.equal(h.cloud.getOfflineResyncBackoffMsForTests(), 3000);
  for (let i = 0; i < 8; i += 1) {
    h.cloud.noteOfflineWatchdogResyncForTests();
  }
  assert.equal(h.cloud.getOfflineResyncBackoffMsForTests(), WATCHDOG_BACKOFF_CAP_MS);
  assert.ok(
    h.cloud.getEffectiveHeartbeatIntervalMsForTests() > WATCHDOG_BACKOFF_CAP_MS,
    'watchdog cap must stay independent from heartbeat interval',
  );
});

async function expectRecoveryPulse(h, flushRounds) {
  const before = h.getHeartbeatCalls();
  await flushAsyncWork(flushRounds || 40);
  assert.equal(
    h.getHeartbeatCalls(),
    before + 1,
    'expected recovery heartbeat pulse, count=' + h.getHeartbeatCalls(),
  );
}

test('recovery resync sends immediate heartbeat within 120000 throttle window', async function () {
  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    assert.equal(h.getHeartbeatCalls(), 1);

    void h.cloud.scheduleCloudResync('online');
    await expectRecoveryPulse(h);
  } finally {
    h.cloud.destroy();
  }
});

test('reconnect handler focus schedules recovery heartbeat', async function () {
  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    h.cloud.invokeReconnectHandlerForTests('focus');
    await expectRecoveryPulse(h);
  } finally {
    h.cloud.destroy();
  }
});

test('reconnect handler pageshow schedules recovery heartbeat', async function () {
  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    h.cloud.invokeReconnectHandlerForTests('pageshow');
    await expectRecoveryPulse(h);
  } finally {
    h.cloud.destroy();
  }
});

test('reconnect handler visibility when visible schedules recovery heartbeat', async function () {
  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    h.cloud.setDocumentVisibilityForTests('visible');
    h.cloud.invokeReconnectHandlerForTests('visibility');
    await expectRecoveryPulse(h);
  } finally {
    h.cloud.destroy();
  }
});

test('clock_gap schedules recovery heartbeat', async function (t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 5000 });
  t.after(function () {
    t.mock.timers.reset();
  });

  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    h.cloud.simulateClockGapForTests();
    await expectRecoveryPulse(h);
  } finally {
    h.cloud.destroy();
  }
});

test('markCloudReachable after wasOffline pulses recovery heartbeat', async function () {
  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    h.cloud.markCloudUnreachableForTests();
    h.cloud.markCloudReachableForTests();
    await expectRecoveryPulse(h);
  } finally {
    h.cloud.destroy();
  }
});

test('kickBoardRecoveryAfterOffline reachable sends recovery heartbeat', async function () {
  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    void h.cloud.kickBoardRecoveryAfterOfflineForTests('reachable');
    await expectRecoveryPulse(h);
  } finally {
    h.cloud.destroy();
  }
});

function bootSlowBoardRecoveryHarness() {
  let heartbeatCalls = 0;
  let releaseBoardRead;
  const boardReady = new Promise(function (resolve) {
    releaseBoardRead = resolve;
  });
  const storage = {};
  const sandbox = {
    globalThis: {},
    window: {},
    document: {
      visibilityState: 'visible',
      getElementById: function () {
        return null;
      },
      addEventListener: function () {},
      removeEventListener: function () {},
    },
    localStorage: storage,
    location: { search: '', reload: function () {} },
    Set: Set,
    Date: Date,
    Intl: Intl,
    Promise: Promise,
    setInterval: setInterval,
    clearInterval: clearInterval,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    addEventListener: function () {},
    removeEventListener: function () {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const files = [
    'js/board/today-board.js',
    'js/transport/board-seq.js',
    'js/receiver/validate-request.js',
    'js/receiver/chime-policy.js',
    'js/receiver/device-command-time.js',
    'js/receiver/cloud-runtime.js',
  ];
  for (let i = 0; i < files.length; i += 1) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, files[i]), 'utf8'), sandbox);
  }

  const boardDoc = {
    data: {
      storeId: 'zz-qa-store-a',
      businessDate: '2026-10-15',
      seq: 1,
      updatedAt: '2026-10-15T08:00:00.000Z',
      source: 'A',
      tickets: [{ no: '2701', status: 'ready', updatedAt: '2026-10-15T08:00:00.000Z' }],
    },
    updateTime: '2026-10-15T08:00:00.000Z',
    httpDate: '',
    httpDateReadable: false,
  };

  const transport = {
    session: {
      ensureIdToken: async function () {
        return 'tok';
      },
      isAuthStopped: function () {
        return false;
      },
      isUploadHalted: function () {
        return false;
      },
    },
    readBoard: async function () {
      await boardReady;
      return boardDoc;
    },
    readDevice: async function () {
      return null;
    },
    cloudApi: {
      boxHeartbeat: async function () {
        heartbeatCalls += 1;
        return { ok: true };
      },
    },
  };

  const cloud = sandbox.QMS.Receiver.bootReceiverCloud({
    storeId: 'zz-qa-store-a',
    deviceId: 'stb-01',
    transport: transport,
    skipBootReceiverCache: true,
    skipInitialCloudKick: true,
    enableTestPollHook: true,
    showCloudOfflineUi: true,
    milkshaRuntime: {
      applyPayload: function () {},
      setCloudOfflineVisible: function () {},
      setCloudPausedVisible: function () {},
    },
  });

  return {
    cloud: cloud,
    getHeartbeatCalls: function () {
      return heartbeatCalls;
    },
    releaseBoardRead: function () {
      releaseBoardRead();
    },
  };
}

test('recovery pulse while board recovery already in flight', async function (t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  t.after(function () {
    t.mock.timers.reset();
  });

  const h = bootSlowBoardRecoveryHarness();
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    void h.cloud.kickBoardRecoveryAfterOfflineForTests('reachable');
    await flushAsyncWork(5);
    assert.ok(h.cloud.isBoardRecoveryInFlightForTests(), 'recovery should be in flight');
    t.mock.timers.tick(2500);
    const before = h.getHeartbeatCalls();
    h.cloud.invokeReconnectHandlerForTests('online');
    await flushAsyncWork(20);
    assert.equal(
      h.getHeartbeatCalls(),
      before + 1,
      'online during in-flight recovery must still pulse heartbeat',
    );
    h.releaseBoardRead();
    await flushAsyncWork(30);
  } finally {
    h.cloud.destroy();
  }
});

test('recovery heartbeat debounce suppresses duplicate within 2s', async function (t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  t.after(function () {
    t.mock.timers.reset();
  });

  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  h.cloud.start();
  try {
    void h.cloud.scheduleCloudResync('online');
    await flushAsyncWork(30);
    assert.equal(h.getHeartbeatCalls(), 1);

    t.mock.timers.tick(500);
    void h.cloud.scheduleCloudResync('focus');
    await flushAsyncWork(30);
    assert.equal(h.getHeartbeatCalls(), 1, 'within 2s debounce should not pulse again');

    t.mock.timers.tick(2000);
    void h.cloud.scheduleCloudResync('focus');
    await flushAsyncWork(30);
    assert.equal(h.getHeartbeatCalls(), 2, 'after 2s debounce window may pulse again');
  } finally {
    h.cloud.destroy();
  }
});

function sampleBoard(seq) {
  return {
    data: {
      storeId: 'zz-qa-store-a',
      businessDate: '2026-10-15',
      seq: seq,
      updatedAt: '2026-10-15T08:00:00.000Z',
      source: 'A',
      tickets: [{ no: '2701', status: 'ready', updatedAt: '2026-10-15T08:00:00.000Z' }],
    },
    updateTime: '2026-10-15T08:00:00.000Z',
    httpDate: '',
    httpDateReadable: false,
  };
}

function bootTimedHarnessWithRtt(rttMs) {
  const storage = {};
  let heartbeatCalls = 0;
  const sandbox = {
    globalThis: {},
    window: {},
    document: {
      visibilityState: 'visible',
      getElementById: function () {
        return null;
      },
      addEventListener: function () {},
      removeEventListener: function () {},
    },
    localStorage: storage,
    location: { search: '', reload: function () {} },
    Set: Set,
    Date: Date,
    Intl: Intl,
    Promise: Promise,
    setInterval: setInterval,
    clearInterval: clearInterval,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    addEventListener: function () {},
    removeEventListener: function () {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const files = [
    'js/board/today-board.js',
    'js/transport/board-seq.js',
    'js/receiver/validate-request.js',
    'js/receiver/chime-policy.js',
    'js/receiver/device-command-time.js',
    'js/receiver/cloud-runtime.js',
  ];
  for (let i = 0; i < files.length; i += 1) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, files[i]), 'utf8'), sandbox);
  }

  const transport = {
    session: {
      ensureIdToken: async function () {
        return 'tok';
      },
      isAuthStopped: function () {
        return false;
      },
      isUploadHalted: function () {
        return false;
      },
    },
    readBoard: async function () {
      return sampleBoard(1);
    },
    readDevice: async function () {
      return null;
    },
    cloudApi: {
      boxHeartbeat: async function () {
        heartbeatCalls += 1;
        if (rttMs > 0) {
          await new Promise(function (resolve) {
            setTimeout(resolve, rttMs);
          });
        }
        return { ok: true };
      },
    },
  };

  const cloud = sandbox.QMS.Receiver.bootReceiverCloud({
    storeId: 'zz-qa-store-a',
    deviceId: 'stb-01',
    transport: transport,
    skipBootReceiverCache: true,
    skipInitialCloudKick: true,
    enableTestPollHook: true,
    showCloudOfflineUi: false,
    onCloudResync: function () {
      return Promise.resolve();
    },
    milkshaRuntime: {
      applyPayload: function () {},
      setCloudOfflineVisible: function () {},
      setCloudPausedVisible: function () {},
    },
  });

  return {
    cloud: cloud,
    getHeartbeatCalls: function () {
      return heartbeatCalls;
    },
  };
}

test('scheduled automatic heartbeat fires every 120000 ms with 300ms RTT (not every 240s)', async function (t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  t.after(function () {
    t.mock.timers.reset();
  });

  const h = bootTimedHarnessWithRtt(300);
  h.cloud.start();
  try {
    void h.cloud.sendHeartbeatForTests();
    t.mock.timers.tick(1000);
    await flushAsyncWork(20);
    assert.equal(h.getHeartbeatCalls(), 1, 'manual baseline at t=0');

    for (let sec = 1; sec <= 120; sec += 1) {
      t.mock.timers.tick(1000);
      await flushAsyncWork(3);
    }
    await flushAsyncWork(20);
    assert.equal(h.getHeartbeatCalls(), 2, 'scheduled heartbeat at 120s');

    for (let sec = 1; sec <= 120; sec += 1) {
      t.mock.timers.tick(1000);
      await flushAsyncWork(3);
    }
    await flushAsyncWork(20);
    assert.equal(h.getHeartbeatCalls(), 3, 'scheduled heartbeat at 240s');
  } finally {
    h.cloud.destroy();
    await flushAsyncWork(10);
  }
});

function bootHeartbeatPayloadHarness(opts) {
  const storage = {};
  let heartbeatCalls = 0;
  let lastHeartbeatPayload = null;
  const heartbeatPayloads = [];
  const eventLog = [];
  let ensureIdTokenCalls = 0;
  let allowHeartbeatOk = !(opts && opts.blockHeartbeatUntilRelease === true);
  let releaseBoardRead;
  const boardReady =
    opts && opts.slowBoardRead
      ? new Promise(function (resolve) {
          releaseBoardRead = resolve;
        })
      : null;
  const sandbox = {
    globalThis: {},
    window: {},
    document: {
      visibilityState: 'visible',
      getElementById: function () {
        return null;
      },
      addEventListener: function () {},
      removeEventListener: function () {},
    },
    localStorage: storage,
    location: { search: '', reload: function () {} },
    Set: Set,
    Date: Date,
    Intl: Intl,
    Promise: Promise,
    setInterval: setInterval,
    clearInterval: clearInterval,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    addEventListener: function () {},
    removeEventListener: function () {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const files = [
    'js/board/today-board.js',
    'js/transport/board-seq.js',
    'js/receiver/validate-request.js',
    'js/receiver/chime-policy.js',
    'js/receiver/device-command-time.js',
    'js/receiver/cloud-runtime.js',
  ];
  for (let i = 0; i < files.length; i += 1) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, files[i]), 'utf8'), sandbox);
  }

  if (!sandbox.QMS.Transport) {
    sandbox.QMS.Transport = {};
  }
  sandbox.QMS.Transport.FirebaseSdkBridge = {
    retryFirebaseAuthSync: async function () {
      ensureIdTokenCalls += 1;
      eventLog.push('auth_refresh');
    },
  };

  const boardDoc = sampleBoard(1);

  const transport = {
    session: {
      ensureIdToken: async function () {
        ensureIdTokenCalls += 1;
        eventLog.push('auth_refresh_fallback');
        return 'tok-refreshed';
      },
      isAuthStopped: function () {
        return false;
      },
      isUploadHalted: function () {
        return false;
      },
    },
    readBoard: async function () {
      if (boardReady) {
        await boardReady;
      }
      return boardDoc;
    },
    readDevice: async function () {
      return null;
    },
    cloudApi: {
      boxHeartbeat: async function (payload) {
        heartbeatCalls += 1;
        lastHeartbeatPayload = payload;
        heartbeatPayloads.push(payload);
        eventLog.push('heartbeat');
        if (!allowHeartbeatOk) {
          throw new Error('heartbeat_blocked_for_test');
        }
        return { ok: true };
      },
    },
  };

  let cloudOfflineVisible = false;
  const cloud = sandbox.QMS.Receiver.bootReceiverCloud({
    storeId: 'zz-qa-store-a',
    deviceId: 'stb-01',
    transport: transport,
    firebaseConfig: { projectId: 'milksha-qms-dev' },
    skipBootReceiverCache: true,
    skipInitialCloudKick: true,
    enableTestPollHook: true,
    showCloudOfflineUi: true,
    milkshaRuntime: {
      applyPayload: function () {},
      setCloudOfflineVisible: function (visible) {
        cloudOfflineVisible = visible === true;
      },
      setCloudPausedVisible: function () {},
    },
  });

  return {
    cloud: cloud,
    getHeartbeatCalls: function () {
      return heartbeatCalls;
    },
    getLastHeartbeatPayload: function () {
      return lastHeartbeatPayload;
    },
    getHeartbeatPayloads: function () {
      return heartbeatPayloads;
    },
    getEnsureIdTokenCalls: function () {
      return ensureIdTokenCalls;
    },
    getEventLog: function () {
      return eventLog.slice();
    },
    getCloudOfflineVisible: function () {
      return cloudOfflineVisible;
    },
    releaseBoardRead: function () {
      if (releaseBoardRead) {
        releaseBoardRead();
      }
    },
    setHeartbeatBlockedForTests: function (blocked) {
      allowHeartbeatOk = !blocked;
    },
  };
}

test('auth refresh runs before recovery heartbeat with exact count and simulatedOffline false', async function () {
  const h = bootHeartbeatPayloadHarness({ slowBoardRead: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    assert.equal(h.getHeartbeatCalls(), 1);
    h.cloud.markCloudUnreachableForTests();
    assert.equal(h.getCloudOfflineVisible(), true);

    void h.cloud.scheduleCloudResync('online');
    await flushAsyncWork(20);
    assert.equal(h.getEnsureIdTokenCalls(), 1, 'resync must refresh auth via retryFirebaseAuthSync');
    assert.equal(
      h.getHeartbeatCalls(),
      2,
      'recovery path must add exactly one heartbeat after baseline',
    );

    const payloads = h.getHeartbeatPayloads();
    const recoveryPayload = payloads[1];
    assert.equal(recoveryPayload.simulatedOffline, false);

    const log = h.getEventLog();
    const authIdx = log.indexOf('auth_refresh');
    const heartbeats = [];
    for (let i = 0; i < log.length; i += 1) {
      if (log[i] === 'heartbeat') {
        heartbeats.push(i);
      }
    }
    assert.ok(authIdx >= 0);
    assert.ok(heartbeats.length >= 2);
    assert.ok(authIdx < heartbeats[1], 'auth refresh must finish before recovery heartbeat');

    h.releaseBoardRead();
    await flushAsyncWork(40);
  } finally {
    h.cloud.destroy();
  }
});

test('recovery pulse before cloud reachable does not clear offline ui', async function (t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  t.after(function () {
    t.mock.timers.reset();
  });

  const h = bootHeartbeatPayloadHarness({ slowBoardRead: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    assert.equal(h.getHeartbeatCalls(), 1);
    h.cloud.markCloudUnreachableForTests();
    assert.equal(h.getCloudOfflineVisible(), true);
    h.setHeartbeatBlockedForTests(true);

    void h.cloud.kickBoardRecoveryAfterOfflineForTests('reachable');
    await flushAsyncWork(3);
    assert.ok(h.cloud.isBoardRecoveryInFlightForTests());
    const beforeBlockedPulse = h.getHeartbeatCalls();

    t.mock.timers.tick(2500);
    h.cloud.invokeReconnectHandlerForTests('online');
    await flushAsyncWork(20);
    assert.equal(
      h.getHeartbeatCalls(),
      beforeBlockedPulse + 1,
      'online after debounce must pulse exactly one blocked heartbeat',
    );
    assert.equal(
      h.getCloudOfflineVisible(),
      true,
      'failed/blocked heartbeat must not clear offline ui',
    );

    h.setHeartbeatBlockedForTests(false);
    h.releaseBoardRead();
    await flushAsyncWork(40);
    assert.equal(h.getCloudOfflineVisible(), false, 'offline ui clears after successful recovery');
  } finally {
    h.cloud.destroy();
  }
});

test('resyncInFlight recovery heartbeat sends simulatedOffline false while offline ui on', async function (t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  t.after(function () {
    t.mock.timers.reset();
  });

  const h = bootHeartbeatPayloadHarness({ slowBoardRead: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    h.cloud.markCloudUnreachableForTests();
    assert.equal(h.getCloudOfflineVisible(), true);
    h.setHeartbeatBlockedForTests(true);

    void h.cloud.scheduleCloudResync('online');
    await flushAsyncWork(20);
    assert.ok(h.cloud.isResyncInFlightForTests(), 'resync should be in flight');
    assert.equal(
      h.getCloudOfflineVisible(),
      true,
      'blocked recovery pulse must not clear offline ui before focus',
    );

    t.mock.timers.tick(2500);
    const before = h.getHeartbeatCalls();
    h.cloud.invokeReconnectHandlerForTests('focus');
    await flushAsyncWork(20);
    assert.equal(h.getHeartbeatCalls(), before + 1, 'focus must pulse exactly one recovery heartbeat');
    assert.equal(
      h.getLastHeartbeatPayload().simulatedOffline,
      false,
      '7949ff2-style pulse without presenceRecoveryPulse would send simulatedOffline true here',
    );

    h.setHeartbeatBlockedForTests(false);
    h.releaseBoardRead();
    await flushAsyncWork(30);
  } finally {
    h.cloud.destroy();
  }
});

test('resyncInFlight scheduleCloudResync still pulses recovery heartbeat', async function (t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  t.after(function () {
    t.mock.timers.reset();
  });

  const h = bootHeartbeatPayloadHarness({ slowBoardRead: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    void h.cloud.scheduleCloudResync('online');
    await flushAsyncWork(5);
    assert.ok(h.cloud.isResyncInFlightForTests(), 'resync should be in flight');

    t.mock.timers.tick(2500);
    const before = h.getHeartbeatCalls();
    void h.cloud.scheduleCloudResync('focus');
    await flushAsyncWork(20);
    assert.equal(
      h.getHeartbeatCalls(),
      before + 1,
      'second resync while in flight must still pulse heartbeat',
    );
    assert.equal(h.getLastHeartbeatPayload().simulatedOffline, false);

    h.releaseBoardRead();
    await flushAsyncWork(30);
  } finally {
    h.cloud.destroy();
  }
});

test('hidden tab background heartbeat fires once per 120s not every 3s', async function (t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  t.after(function () {
    t.mock.timers.reset();
  });

  const h = bootTimedHarnessWithRtt(0);
  h.cloud.setDocumentVisibilityForTests('hidden');
  h.cloud.start();
  try {
    const stepSeconds = async function (fromSec, toSec) {
      for (let sec = fromSec; sec <= toSec; sec += 1) {
        t.mock.timers.tick(1000);
        await flushAsyncWork(2);
      }
    };

    await stepSeconds(1, 9);
    assert.equal(h.getHeartbeatCalls(), 0, 'no heartbeat at 3s/6s/9s window');

    await stepSeconds(10, 120);
    assert.equal(h.getHeartbeatCalls(), 1, 'first background heartbeat at 120s');

    await stepSeconds(121, 240);
    assert.equal(h.getHeartbeatCalls(), 2, 'second background heartbeat at 240s');

    await stepSeconds(241, 250);
    assert.equal(h.getHeartbeatCalls(), 2, 'no third heartbeat before 360s at 250s');
  } finally {
    h.cloud.destroy();
  }
});