'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const EXPECTED_MS = 120000;

function loadConfigResolve() {
  const sandbox = {
    location: { hostname: '127.0.0.1', protocol: 'http:', search: '' },
    MILKSHA_FIREBASE_CONFIG: {},
    localStorage: {
      _data: {},
      getItem(k) {
        return this._data[k] ?? null;
      },
      setItem(k, v) {
        this._data[k] = String(v);
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/transport/cloud-settings.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js/transport/config-resolve.js'), 'utf8'), sandbox);
  return sandbox.QMS.Transport;
}

test('MILKSHA_FIREBASE_CONFIG default heartbeatIntervalMs is 120000', function () {
  const sandbox = { MILKSHA_FIREBASE_CONFIG: {} };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'config/firebase.js'), 'utf8'), sandbox);
  assert.equal(sandbox.MILKSHA_FIREBASE_CONFIG.heartbeatIntervalMs, EXPECTED_MS);
});

test('config-resolve sharedTiming default heartbeatIntervalMs is 120000', function () {
  const T = loadConfigResolve();
  const params = new URLSearchParams('');
  const cfg = T.resolveFirebaseConfig(params, {});
  assert.equal(cfg.heartbeatIntervalMs, EXPECTED_MS);
});

test('store-list ONLINE_WINDOW_SEC_DEFAULT aligns with 6 minute cloud window', function () {
  const sandbox = { QMS: { Controller: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'controller/store-list.js'), 'utf8'), sandbox);
  assert.equal(sandbox.QMS.Controller.StoreList.ONLINE_WINDOW_SEC_DEFAULT, 360);
});

test('controller default heartbeat timeout field is 360 seconds', function () {
  const html = fs.readFileSync(path.join(ROOT, 'controller/index.html'), 'utf8');
  assert.match(html, /fld-heartbeat-timeout[^>]+value="360"/);
});

test('local-cloud-shim LOCAL_DEVICE_STALE_MS is 300000 (5 min)', function () {
  const src = fs.readFileSync(path.join(ROOT, 'js/transport/local-cloud-shim.js'), 'utf8');
  assert.match(src, /LOCAL_DEVICE_STALE_MS\s*=\s*300000/);
});