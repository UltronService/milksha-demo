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
      return null;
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

test('recovery resync sends immediate heartbeat within 120000 throttle window', async function () {
  const h = bootDefaultHarness({ skipInitialCloudKick: true });
  h.cloud.start();
  try {
    await h.cloud.sendHeartbeatForTests();
    await flushAsyncWork(20);
    const before = h.getHeartbeatCalls();
    assert.equal(before, 1);

    await h.cloud.scheduleCloudResync('online');
    await flushAsyncWork(40);
    assert.equal(
      h.getHeartbeatCalls(),
      before + 1,
      'resync recovery must send non-automatic heartbeat without waiting 120s',
    );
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
  let afterFirstPeriod = 0;
  h.cloud.start();
  try {
    void h.cloud.sendHeartbeatForTests();
    t.mock.timers.tick(1000);
    await flushAsyncWork(20);
    assert.equal(h.getHeartbeatCalls(), 1, 'baseline at t=0');

    t.mock.timers.tick(DEFAULT_HEARTBEAT_MS);
    await flushAsyncWork(15);
    t.mock.timers.tick(1000);
    await flushAsyncWork(20);
    afterFirstPeriod = h.getHeartbeatCalls();
    assert.ok(
      afterFirstPeriod >= 2,
      'expected at least one scheduled heartbeat after 120s, got ' + afterFirstPeriod,
    );

    t.mock.timers.tick(DEFAULT_HEARTBEAT_MS);
    await flushAsyncWork(15);
    t.mock.timers.tick(1000);
    await flushAsyncWork(20);
  } finally {
    h.cloud.destroy();
    await flushAsyncWork(10);
  }

  const total = h.getHeartbeatCalls();
  assert.ok(
    total >= 3,
    'expected heartbeats at 0s, 120s, and 240s (not 240s-only cadence); got ' + total,
  );
  assert.ok(
    afterFirstPeriod >= 2,
    'first 120s period should include scheduled heartbeat; got ' + afterFirstPeriod,
  );
});