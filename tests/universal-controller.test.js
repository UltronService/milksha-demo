'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function loadUniversalPicker() {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'controller/universal-store-picker.js'), 'utf8'), sandbox);
  return sandbox.QMS.Controller.UniversalStorePicker;
}

function loadBoardPreview() {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'controller/controller-board-preview.js'), 'utf8'), sandbox);
  return sandbox.QMS.Controller.BoardPreview;
}

function loadStoreList() {
  const sandbox = { fetch: async function () { throw new Error('fetch not mocked'); } };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'controller/store-list.js'), 'utf8'), sandbox);
  return sandbox.QMS.Controller.StoreList;
}

const SAMPLE_STORES = [
  { storeId: 's030540', name: 's030540', online: true, test: false },
  { storeId: 's120030', name: 's120030', online: true, test: false },
  { storeId: 'a17', name: 'a17', online: false, test: false },
  { storeId: 'c030020', name: 'c030020', online: true, test: false },
  { storeId: 'zz-qa-store-a', name: 'QA A', online: false, test: true },
];

test('1: menu lists enabled stores minus s120030, a17, c030020; test stores labeled', function () {
  const S = loadStoreList();
  const U = loadUniversalPicker();
  const filtered = S.filterStoresForUniversalPicker(SAMPLE_STORES);
  const ids = filtered.map((s) => s.storeId);
  assert.deepEqual(ids, ['s030540', 'zz-qa-store-a']);
  const qa = filtered.find((s) => s.storeId === 'zz-qa-store-a');
  assert.equal(qa.test, true);
  assert.match(U.formatUniversalStoreOptionLabel(qa), /測試/);
});

test('2: ?store= URL selects that store when not blocked', function () {
  const U = loadUniversalPicker();
  const id = U.resolveInitialUniversalStoreId({
    urlStore: 's030540',
    savedStore: 'zz-qa-store-a',
    enabledStores: SAMPLE_STORES,
  });
  assert.equal(id, 's030540');
});

test('2b: blocked URL store falls back to saved then first enabled', function () {
  const U = loadUniversalPicker();
  assert.equal(
    U.resolveInitialUniversalStoreId({
      urlStore: 'c030020',
      savedStore: 's030540',
      enabledStores: SAMPLE_STORES,
    }),
    's030540',
  );
  const fromList = U.resolveInitialUniversalStoreId({
    urlStore: 's120030',
    savedStore: '',
    enabledStores: SAMPLE_STORES,
  });
  assert.equal(fromList, 's030540');
});

test('3: switch confirm applies pending id; cancel keeps committed', function () {
  const U = loadUniversalPicker();
  assert.equal(
    U.applyStoreSwitchDecision({ action: 'cancel', pendingId: 's030540', committedId: 'zz-qa-store-a' }),
    'zz-qa-store-a',
  );
  assert.equal(
    U.applyStoreSwitchDecision({ action: 'confirm', pendingId: 's030540', committedId: 'zz-qa-store-a' }),
    's030540',
  );
});

test('3b: confirm switch returns storage key target for persistence', function () {
  const U = loadUniversalPicker();
  assert.equal(U.LAST_STORE_STORAGE_KEY, 'milksha:controller:universal-last-store');
});

test('4: manual store format validation blocks bad input', function () {
  const U = loadUniversalPicker();
  assert.equal(U.isValidManualStoreId('s020500'), true);
  assert.equal(U.isValidManualStoreId('S020500'), false);
  assert.equal(U.isValidManualStoreId('s02050'), false);
  assert.equal(U.isValidManualStoreId('zz-qa-store-a'), false);
});

test('4b: offline badge when manual id not in cloud list', function () {
  const U = loadUniversalPicker();
  const known = new Set(['s030540', 'zz-qa-store-a']);
  assert.equal(U.shouldShowBoardOfflineBadge('s020500', known), true);
  assert.equal(U.shouldShowBoardOfflineBadge('s030540', known), false);
});

test('5: board preview URL tracks selected store; demo mode uses local demo', function () {
  const B = loadBoardPreview();
  const live = B.buildCloudBoardPreviewUrl('s030540');
  assert.match(live, /^https:\/\/ultronservice\.github\.io\/milksha-demo\/\?/);
  assert.match(live, /mode=cloud/);
  assert.match(live, /motion=on/);
  assert.match(live, /store=s030540/);
  assert.doesNotMatch(live, /\?$/);
  const demo = B.buildDemoBoardPreviewHref('s030540', 'https://example.test/controller/index.html');
  assert.match(demo, /demo=1/);
  assert.match(demo, /mode=local/);
  assert.match(demo, /store=s030540/);
  assert.equal(B.pickBoardPreviewSrc('s030540', { previewDemo: false }), live);
});

test('5b: scale keeps 1080x1920 aspect within panel', function () {
  const B = loadBoardPreview();
  const scale = B.computeBoardPreviewScale({
    scalerWidth: 400,
    viewportHeight: 800,
    scalerTop: 120,
    panelBottom: 780,
  });
  assert.ok(scale > 0);
  assert.ok(scale < 1);
  const heightUsed = Math.round(B.BOARD_FRAME_HEIGHT * scale);
  assert.ok(heightUsed <= 800 - 120);
});

test('5c: push numbers uses current store id helper', function () {
  const U = loadUniversalPicker();
  assert.equal(U.storeIdForOutboundRequest('zz-qa-store-a'), 'zz-qa-store-a');
});

test('blocked store rejects send eligibility', function () {
  const U = loadUniversalPicker();
  assert.equal(U.canOperateStore('c030020'), false);
  assert.equal(U.canOperateStore('s030540'), true);
});