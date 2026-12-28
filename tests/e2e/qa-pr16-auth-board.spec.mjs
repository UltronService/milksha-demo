import { test, expect } from '@playwright/test';
import {
  urlsForMode,
  PORT_SITE,
  PORT_CLOUD,
  ensureCloudRunning,
  restartCloud,
  E2E_CLOUD_STORE_ID,
} from './harness.mjs';

function firestoreUrls() {
  const { base } = urlsForMode('firestore');
  const gw = `127.0.0.1:${PORT_SITE}`;
  const recv =
    `${base}/receiver-demo/?mode=firestore&store=${E2E_CLOUD_STORE_ID}&device=stb-01` +
    `&gateway=${gw}&emulatorPrefix=__emulator&key=fake-api-key-for-emulator&project=milksha-qms-dev`;
  return { base, recv };
}

function cloudSettingsInitScript() {
  return () => {
    try {
      localStorage.clear();
      localStorage.setItem(
        'milksha:cloud-settings',
        JSON.stringify({
          projectId: 'milksha-qms-dev',
          apiKey: 'e2e-placeholder-key',
          region: 'asia-east1',
          useEmulator: false,
          gateway: '',
        }),
      );
    } catch {
      /* ignore */
    }
  };
}

function firestoreCloudSettingsInitScript() {
  return () => {
    try {
      if (!sessionStorage.getItem('__e2e_firestore_cloud_settings')) {
        sessionStorage.setItem('__e2e_firestore_cloud_settings', '1');
        localStorage.clear();
      }
      localStorage.setItem(
        'milksha:cloud-settings',
        JSON.stringify({
          projectId: 'milksha-qms-dev',
          apiKey: 'fake-api-key-for-emulator',
          region: 'asia-east1',
          useEmulator: true,
          gateway: `${window.location.hostname}:${window.location.port}`,
          emulatorPrefix: '__emulator',
        }),
      );
    } catch {
      /* ignore */
    }
  };
}

test('malformed cfg hash is removed from url', async ({ browser }) => {
  const { base } = urlsForMode('cloud');
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${base}/receiver-demo/?mode=cloud&store=zz-qa-store-a#cfg=%%%bad%%%`);
  await page.waitForTimeout(300);
  expect(page.url()).not.toMatch(/cfg=/);
  await ctx.close();
});

test('receiver devLogin body has no accessCode field', async ({ browser }) => {
  const { base } = urlsForMode('firestore');
  const ctx = await browser.newContext();
  await ctx.addInitScript(cloudSettingsInitScript());
  const receiver = await ctx.newPage();
  let devLoginBodies = [];
  await receiver.route('**/devLogin', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    devLoginBodies.push(body);
    await route.continue();
  });
  await receiver.goto(
    `${base}/receiver-demo/?mode=firestore&store=zz-qa-store-a&device=stb-01&code=evil-code`,
  );
  await receiver.waitForTimeout(1500);
  expect(devLoginBodies.length).toBeGreaterThan(0);
  expect(devLoginBodies[0].accessCode).toBeUndefined();
  await ctx.close();
});

test('receiver auth 401 retries devLogin without pinning auth-stopped', async ({ browser }) => {
  const { base } = urlsForMode('firestore');
  const ctx = await browser.newContext();
  await ctx.addInitScript(cloudSettingsInitScript());
  const receiver = await ctx.newPage();
  let attempts = 0;
  await receiver.route('**/devLogin', async (route) => {
    attempts += 1;
    await route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'invalid_token', message: 'expired' }),
    });
  });
  await receiver.goto(
    `${base}/receiver-demo/?mode=firestore&store=zz-qa-store-a&device=stb-01&testAuthRecheckMs=500`,
  );
  await receiver.waitForTimeout(3500);
  expect(attempts).toBeGreaterThanOrEqual(2);
  expect(attempts).toBeLessThanOrEqual(4);
  await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-auth-stopped', '1');
  await ctx.close();
});

test('receiver auth 403 does not retry devLogin', async ({ browser }) => {
  const { base } = urlsForMode('firestore');
  const ctx = await browser.newContext();
  await ctx.addInitScript(cloudSettingsInitScript());
  const receiver = await ctx.newPage();
  let attempts = 0;
  await receiver.route('**/devLogin', async (route) => {
    attempts += 1;
    await route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'forbidden', message: 'no access' }),
    });
  });
  await receiver.goto(
    `${base}/receiver-demo/?mode=firestore&store=zz-qa-store-a&device=stb-01&testAuthRecheckMs=120000`,
  );
  await receiver.waitForTimeout(2000);
  expect(attempts).toBeLessThanOrEqual(2);
  await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-upload-stopped', '1');
  await ctx.close();
});

const BOOT_HTTP_DATE = 'Sat, 03 Oct 2026 12:00:00 GMT';
const BOOT_SERVER_MS = Date.parse(BOOT_HTTP_DATE);
const AFTER_BOOT_ISSUED_AT = new Date(BOOT_SERVER_MS + 1000).toISOString();
const STALE_ISSUED_AT = '2020-01-01T12:00:00.000Z';

async function seedPendingReload(issuedAtOrOpts, id) {
  await ensureCloudRunning();
  let issuedAt = issuedAtOrOpts;
  let issuedAtMs;
  if (issuedAtOrOpts && typeof issuedAtOrOpts === 'object') {
    issuedAt = issuedAtOrOpts.issuedAt;
    issuedAtMs = issuedAtOrOpts.issuedAtMs;
    id = issuedAtOrOpts.id || id;
  }
  const body = {
    storeId: 'zz-qa-store-a',
    deviceId: 'stb-01',
    id: id || `cmd-${String(issuedAt)}`,
    type: 'reload',
    params: {},
  };
  if (issuedAtMs != null) {
    body.issuedAtMs = issuedAtMs;
  } else {
    body.issuedAt =
      typeof issuedAt === 'number' ? new Date(issuedAt).toISOString() : String(issuedAt);
  }
  const res = await fetch(`http://127.0.0.1:${PORT_CLOUD}/test/devicePendingCommand`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.ok).toBe(true);
}

function deviceClockSkewInitScript(fixedIso) {
  const iso = fixedIso;
  return () => {
    const RealDate = Date;
    const fixed = RealDate.parse(iso);
    function MockDate(...args) {
      if (args.length === 0) {
        return new RealDate(fixed);
      }
      return new RealDate(...args);
    }
    MockDate.now = function () {
      return fixed;
    };
    MockDate.parse = RealDate.parse;
    MockDate.UTC = RealDate.UTC;
    window.Date = MockDate;
  };
}

async function wireFirestoreAuthRoutes(receiver, options = {}) {
  const bootDate = options.bootDate || BOOT_HTTP_DATE;
  const auth401First = Boolean(options.auth401First);
  const devLoginToFakeCloud = Boolean(options.devLoginToFakeCloud);
  let devLoginAttempts = 0;
  await receiver.route('**/boxHeartbeat**', async (route) => {
    await route.continue();
  });
  await receiver.route('**/devLogin', async (route) => {
    devLoginAttempts += 1;
    if (devLoginToFakeCloud) {
      await route.continue();
      return;
    }
    if (auth401First && devLoginAttempts <= 2) {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'invalid_token', message: 'expired' }),
      });
      return;
    }
    await route.continue();
  });
  await receiver.route('**/accounts:signInWithCustomToken**', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { Date: bootDate },
      contentType: 'application/json',
      body: JSON.stringify({
        idToken: 'e2e-fake-id-token',
        refreshToken: 'e2e-fake-refresh-token',
        expiresIn: 3600,
      }),
    });
  });
  await receiver.route('**/token?key=**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id_token: 'e2e-fake-id-token',
        refresh_token: 'e2e-fake-refresh-token',
        expires_in: 3600,
      }),
    });
  });
  return {
    getDevLoginAttempts: () => devLoginAttempts,
  };
}

async function waitReceiverCloudReady(receiver) {
  await receiver.waitForFunction(
    () =>
      window.receiverCloud &&
      typeof window.receiverCloud.pollDeviceForTests === 'function',
    null,
    { timeout: 20000 },
  );
}

async function kickDevicePoll(receiver) {
  for (let i = 0; i < 25; i += 1) {
    try {
      const outcome = await receiver.evaluate(async () => {
        if (
          !window.receiverCloud ||
          typeof window.receiverCloud.pollDeviceForTests !== 'function'
        ) {
          return { ready: false };
        }
        const poll = await window.receiverCloud.pollDeviceForTests();
        return { ready: true, reloadFired: Boolean(poll && poll.reloadFired) };
      });
      if (outcome && outcome.reloadFired) {
        return;
      }
    } catch {
      /* navigation during poll ends the execution context */
      return;
    }
    await receiver.waitForTimeout(150);
  }
}

async function expectNoNavigationFor(receiver, ms) {
  let extra = 0;
  const onNav = () => {
    extra += 1;
  };
  receiver.on('framenavigated', onNav);
  await receiver.waitForTimeout(ms);
  receiver.off('framenavigated', onNav);
  expect(extra).toBe(0);
}

test('receiver skips stale pending reload when localStorage cleared', async ({ browser }) => {
  test.setTimeout(90000);
  await ensureCloudRunning();
  await fetch(`http://127.0.0.1:${PORT_CLOUD}/test/reset`, { method: 'POST' });
  const { recv, base } = firestoreUrls();
  const deviceUrl =
    `${base}/__emulator/v1/projects/milksha-qms-dev/databases/(default)/documents/stores/zz-qa-store-a/devices/stb-01`;
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => {
    try {
      localStorage.clear();
    } catch {
      /* ignore */
    }
  });
  await ctx.addInitScript(firestoreCloudSettingsInitScript());
  const receiver = await ctx.newPage();
  await wireFirestoreAuthRoutes(receiver);
  let loadCount = 0;
  receiver.on('framenavigated', () => {
    loadCount += 1;
  });
  await receiver.goto(`${recv}&testDevicePollMs=400`);
  await waitReceiverCloudReady(receiver);
  await seedPendingReload(STALE_ISSUED_AT, 'stale-reload-cmd');
  await kickDevicePoll(receiver);
  await receiver.waitForTimeout(15000);
  expect(loadCount).toBe(1);
  await expect
    .poll(
      async () => {
        const pendingRes = await fetch(deviceUrl, {
          headers: { Authorization: 'Bearer e2e-fake-id-token' },
        });
        const pendingDoc = await pendingRes.json();
        const pending = pendingDoc.fields && pendingDoc.fields.pendingCommand;
        if (!pending || pending.nullValue != null) {
          return true;
        }
        const map = pending.mapValue && pending.mapValue.fields;
        if (!map || Object.keys(map).length === 0) {
          return true;
        }
        return false;
      },
      { timeout: 25000, intervals: [400] },
    )
    .toBe(true);
  await ctx.close();
});

test('receiver runs post-boot reload command exactly once', async ({ browser }) => {
  test.setTimeout(90000);
  await ensureCloudRunning();
  await fetch(`http://127.0.0.1:${PORT_CLOUD}/test/reset`, { method: 'POST' });
  const { recv } = firestoreUrls();
  const ctx = await browser.newContext();
  await ctx.addInitScript(firestoreCloudSettingsInitScript());
  const receiver = await ctx.newPage();
  await wireFirestoreAuthRoutes(receiver);
  await receiver.goto(`${recv}&testDevicePollMs=400`);
  await waitReceiverCloudReady(receiver);
  await seedPendingReload({ issuedAtMs: BOOT_SERVER_MS + 1000, id: 'post-boot-reload' });
  const firstReload = receiver.waitForEvent('framenavigated', { timeout: 45000 });
  await kickDevicePoll(receiver);
  await firstReload;
  await expectNoNavigationFor(receiver, 15000);
  await ctx.close();
});

test('receiver reloads once when fake cloud never clears pendingCommand', async ({ browser }) => {
  test.setTimeout(90000);
  await ensureCloudRunning();
  await fetch(`http://127.0.0.1:${PORT_CLOUD}/test/reset`, { method: 'POST' });
  await fetch(`http://127.0.0.1:${PORT_CLOUD}/test/pendingCommandMode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clearOnAck: false }),
  });
  const { recv, base } = firestoreUrls();
  const deviceUrl =
    `${base}/__emulator/v1/projects/milksha-qms-dev/databases/(default)/documents/stores/zz-qa-store-a/devices/stb-01`;
  const ctx = await browser.newContext();
  await ctx.addInitScript(firestoreCloudSettingsInitScript());
  const receiver = await ctx.newPage();
  await wireFirestoreAuthRoutes(receiver);
  await receiver.goto(`${recv}&testDevicePollMs=400`);
  await waitReceiverCloudReady(receiver);
  await seedPendingReload({ issuedAtMs: BOOT_SERVER_MS + 1000, id: 'keep-pending-reload' });
  const firstReload = receiver.waitForEvent('framenavigated', { timeout: 45000 });
  await kickDevicePoll(receiver);
  await firstReload;
  await expectNoNavigationFor(receiver, 15000);
  const pendingRes = await fetch(deviceUrl, {
    headers: { Authorization: 'Bearer e2e-fake-id-token' },
  });
  const pendingDoc = await pendingRes.json();
  expect(Boolean(pendingDoc.fields && pendingDoc.fields.pendingCommand)).toBe(true);
  await ctx.close();
});

test('receiver 403 after board data keeps numbers halts upload heartbeats and recovers', async ({ browser }) => {
  test.setTimeout(120000);
  await restartCloud();
  await fetch(`http://127.0.0.1:${PORT_CLOUD}/test/reset`, { method: 'POST' });
  const { recv } = firestoreUrls();
  let heartbeatCalls = 0;
  const ctx = await browser.newContext();
  await ctx.addInitScript(firestoreCloudSettingsInitScript());
  const receiver = await ctx.newPage();
  await wireFirestoreAuthRoutes(receiver, { devLoginToFakeCloud: true });
  await receiver.route('**/accounts:signInWithCustomToken**', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { Date: BOOT_HTTP_DATE },
      contentType: 'application/json',
      body: JSON.stringify({
        idToken: 'e2e-fake-id-token',
        refreshToken: 'e2e-fake-refresh-token',
        expiresIn: 3600,
      }),
    });
  });
  await receiver.route('**/boxHeartbeat**', async (route) => {
    heartbeatCalls += 1;
    await route.continue();
  });
  await receiver.goto(`${recv}&testDevicePollMs=800&testHeartbeatMs=800&testAuthRecheckMs=1000`);
  await receiver.waitForTimeout(800);
  await receiver.evaluate(() => {
    window.receiverDemo.pushFromObject(
      window.receiverDemo.wrapPayload([{ source_type: 'From_Store_OK', number: '5566' }]),
    );
  });
  await expect(receiver.locator('.rcv-ready .rcv-num').filter({ hasText: '5566' })).toBeVisible();
  await waitReceiverCloudReady(receiver);
  let devLoginFail = false;
  await receiver.route('**/devLogin', async (route) => {
    if (devLoginFail) {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'store_not_allowed', message: 'store not allowed' }),
      });
      return;
    }
    await route.continue();
  });
  devLoginFail = true;
  await receiver.evaluate(() => {
    const authKey = Object.keys(localStorage).find((k) => k.startsWith('milksha:auth:'));
    if (authKey) {
      const parsed = JSON.parse(localStorage.getItem(authKey) || '{}');
      parsed.expiresAtMs = Date.now() - 1000;
      parsed.refreshToken = '';
      localStorage.setItem(authKey, JSON.stringify(parsed));
    }
    if (typeof window.__forceReceiverAuthRecheck === 'function') {
      window.__forceReceiverAuthRecheck({ clearSession: true });
    }
  });
  await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-upload-stopped', '1', {
    timeout: 20000,
  });
  await expect(receiver.locator('.rcv-ready .rcv-num').filter({ hasText: '5566' })).toBeVisible();
  const hbBefore = heartbeatCalls;
  await receiver.waitForTimeout(3500);
  expect(heartbeatCalls).toBe(hbBefore);
  devLoginFail = false;
  await receiver.waitForTimeout(1100);
  await expect
    .poll(
      async () => {
        const attr = await receiver.locator('#rcv-stage').getAttribute('data-upload-stopped');
        return attr !== '1';
      },
      { timeout: 15000, intervals: [500] },
    )
    .toBe(true);
  await ctx.close();
});

test('receiver stale reload skipped when STB clock is far in the future', async ({ browser }) => {
  test.setTimeout(90000);
  await ensureCloudRunning();
  await fetch(`http://127.0.0.1:${PORT_CLOUD}/test/reset`, { method: 'POST' });
  await seedPendingReload(STALE_ISSUED_AT, 'skew-future-stale');
  const { recv } = firestoreUrls();
  const ctx = await browser.newContext();
  await ctx.addInitScript(deviceClockSkewInitScript('2055-06-01T00:00:00.000Z'));
  await ctx.addInitScript(() => {
    try {
      localStorage.clear();
    } catch {
      /* ignore */
    }
  });
  await ctx.addInitScript(firestoreCloudSettingsInitScript());
  const receiver = await ctx.newPage();
  await wireFirestoreAuthRoutes(receiver);
  let loadCount = 0;
  receiver.on('framenavigated', () => {
    loadCount += 1;
  });
  await receiver.goto(`${recv}&testDevicePollMs=400`);
  await waitReceiverCloudReady(receiver);
  await kickDevicePoll(receiver);
  await receiver.waitForTimeout(12000);
  expect(loadCount).toBe(1);
  await ctx.close();
});

test('receiver post-boot reload runs once when STB clock is far in the past', async ({ browser }) => {
  test.setTimeout(90000);
  await ensureCloudRunning();
  await fetch(`http://127.0.0.1:${PORT_CLOUD}/test/reset`, { method: 'POST' });
  const { recv } = firestoreUrls();
  const ctx = await browser.newContext();
  await ctx.addInitScript(deviceClockSkewInitScript('1975-01-01T00:00:00.000Z'));
  await ctx.addInitScript(firestoreCloudSettingsInitScript());
  const receiver = await ctx.newPage();
  await wireFirestoreAuthRoutes(receiver);
  await receiver.goto(`${recv}&testDevicePollMs=400`);
  await waitReceiverCloudReady(receiver);
  await seedPendingReload({ issuedAtMs: BOOT_SERVER_MS + 1000, id: 'skew-past-reload' });
  const firstReload = receiver.waitForEvent('framenavigated', { timeout: 45000 });
  await kickDevicePoll(receiver);
  await firstReload;
  await expectNoNavigationFor(receiver, 12000);
  await ctx.close();
});

test('receiver honors issuedAtMs when present on pending reload', async ({ browser }) => {
  test.setTimeout(90000);
  await ensureCloudRunning();
  await fetch(`http://127.0.0.1:${PORT_CLOUD}/test/reset`, { method: 'POST' });
  const { recv } = firestoreUrls();
  const ctx = await browser.newContext();
  await ctx.addInitScript(firestoreCloudSettingsInitScript());
  const receiver = await ctx.newPage();
  await wireFirestoreAuthRoutes(receiver);
  await receiver.goto(`${recv}&testDevicePollMs=400`);
  await waitReceiverCloudReady(receiver);
  await seedPendingReload({
    issuedAt: STALE_ISSUED_AT,
    issuedAtMs: BOOT_SERVER_MS + 5000,
    id: 'ms-overrides-stale-string',
  });
  const firstReload = receiver.waitForEvent('framenavigated', { timeout: 45000 });
  await kickDevicePoll(receiver);
  await firstReload;
  await ctx.close();
});
