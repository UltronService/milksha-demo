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
    storeId: 'c030020',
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