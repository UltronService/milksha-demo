import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clickControllerDevButton,
  connectController,
  ensureCloudRunning,
  E2E_CLOUD_STORE_ID,
  fillControllerDevField,
  PORT_SITE,
  resetCloudState,
  selectControllerDevField,
  urlsForMode,
} from './harness.mjs';
import { e2eArtifactsDir } from './artifact-dir.mjs';

const ART = e2eArtifactsDir();
const VIEW = { width: 1920, height: 1080 };
const COMMITTED_DIR = join(dirname(fileURLToPath(import.meta.url)), 'committed-artifacts');

const CONNECTION_TEXT_RE = /連線中|尚未連線|連線失敗|連線中斷/;

async function openNetZone(controller) {
  await controller.evaluate(() => {
    const zone = document.getElementById('sec-net');
    if (!zone) return;
    const body = zone.querySelector('.zone-body');
    const toggle = zone.querySelector('.zone-toggle');
    if (body) body.hidden = false;
    if (toggle) toggle.setAttribute('aria-expanded', 'true');
  });
  await expect(controller.locator('#btn-offline')).toBeVisible();
}

async function assertGuestBoardHasNoConnectionUi(receiver) {
  await expect(receiver.getByText('連線中')).toHaveCount(0);
  await expect(receiver.locator('[data-connection-status]')).toHaveCount(0);
  const stageText = await receiver.locator('#rcv-stage').innerText();
  expect(stageText).not.toMatch(CONNECTION_TEXT_RE);
}

const QA_E2E_STORE_LABEL = '門市';

/** Same guest layout as cold boot before any board payload (no 「目前沒有號碼」). */
async function assertGuestStoreNameOnly(receiver, storeLabel) {
  const expectedLabel = storeLabel ?? '迷客夏臺南東安店';
  await expect(receiver.locator('#rcv-store-label')).toHaveText(expectedLabel);
  const stageText = await receiver.locator('#rcv-stage').innerText();
  expect(stageText).not.toContain('s120030');
  expect(stageText).not.toMatch(/milkshas\d+/i);
  expect(stageText).not.toContain('stb-01');
}

async function assertBootNoDataBoard(receiver, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  await assertGuestStoreNameOnly(receiver, options.storeLabel);
  await expect(receiver.locator('.rcv-ready .rcv-ztitle')).toContainText('可取餐');
  await expect(receiver.locator('.rcv-prep .rcv-ztitle')).toContainText('製作中');
  await expect(receiver.locator('#rcv-empty-board-hint')).toBeHidden();
  await expect(receiver.locator('#rcv-grid-ready')).toBeHidden();
  await expect(receiver.locator('#rcv-grid-prep')).toBeHidden();
  await expect(receiver.locator('.rcv-ready .rcv-num').filter({ hasText: /\S/ })).toHaveCount(0);
  await expect(receiver.locator('.rcv-prep .rcv-num').filter({ hasText: /\S/ })).toHaveCount(0);
}

function cloudSettingsInitScript() {
  return () => {
    try {
      localStorage.clear();
      sessionStorage.clear();
      localStorage.setItem(
        'milksha:cloud-settings',
        JSON.stringify({
          projectId: 'milksha-qms-dev',
          apiKey: 'e2e-placeholder-key',
          accessCode: 'fake-milksha-controller-access-code',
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

test.describe('guest board never shows connection status', () => {
  test('offline boot with empty cache does not show empty hint', async ({ browser }) => {
    await ensureCloudRunning();
    await resetCloudState({ seedDevice: true });
    const { base } = urlsForMode('firestore');
    const gw = `127.0.0.1:${PORT_SITE}`;
    const recv =
      `${base}/receiver-demo/?mode=firestore&store=${E2E_CLOUD_STORE_ID}&device=stb-01` +
      `&gateway=${gw}&emulatorPrefix=__emulator&key=fake-api-key-for-emulator&project=milksha-qms-dev`;
    const ctx = await browser.newContext({ deviceScaleFactor: 1 });
    await ctx.addInitScript((storeId) => {
      try {
        localStorage.clear();
        sessionStorage.clear();
        const bd = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Taipei',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(new Date());
        localStorage.setItem(
          'milksha:cloud-settings',
          JSON.stringify({
            projectId: 'milksha-qms-dev',
            apiKey: 'e2e-placeholder-key',
            accessCode: 'fake-milksha-controller-access-code',
            region: 'asia-east1',
            useEmulator: false,
            gateway: '',
          }),
        );
        const updatedAt = new Date().toISOString();
        localStorage.setItem(
          'milksha:receiver-cache:' + storeId,
          JSON.stringify({
            seq: 1,
            numberContent: [],
            businessDate: bd,
            boardUpdatedAt: updatedAt,
          }),
        );
      } catch {
        /* ignore */
      }
    }, E2E_CLOUD_STORE_ID);
    const receiver = await ctx.newPage();
    await receiver.setViewportSize(VIEW);
    await receiver.route('**/readBoard', async (route) => {
      await route.abort('failed');
    });
    await receiver.goto(recv);
    await receiver.waitForTimeout(2500);
    await assertBootNoDataBoard(receiver, { storeLabel: QA_E2E_STORE_LABEL });
    await ctx.close();
  });

  test('boot before first board data: headers only, no empty hint', async ({ browser }) => {
    const { base } = urlsForMode('local');
    const bootUrl = `${base}/receiver-demo/?store=${E2E_CLOUD_STORE_ID}&device=stb-01`;
    const ctx = await browser.newContext({ deviceScaleFactor: 1 });
    await ctx.addInitScript(() => {
      try {
        localStorage.clear();
        sessionStorage.clear();
      } catch {
        /* ignore */
      }
    });
    const receiver = await ctx.newPage();
    await receiver.setViewportSize(VIEW);
    await receiver.goto(bootUrl);
    await assertBootNoDataBoard(receiver, { storeLabel: QA_E2E_STORE_LABEL });
    await assertGuestBoardHasNoConnectionUi(receiver);
    mkdirSync(COMMITTED_DIR, { recursive: true });
    const committedPath = join(COMMITTED_DIR, 'board-boot-no-data-1920.png');
    await receiver.screenshot({ path: committedPath, fullPage: false });
    await receiver.screenshot({ path: `${ART}/board-boot-no-data-1920.png`, fullPage: false });
    await ctx.close();
  });

  test('offline with numbers keeps display without connection hint', async ({ browser }) => {
    await resetCloudState();
    const { recv, ctrl } = urlsForMode('local');
    const ctx = await browser.newContext({ deviceScaleFactor: 1 });
    await ctx.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('__e2e_init')) {
          localStorage.clear();
          sessionStorage.setItem('__e2e_init', '1');
        }
      } catch {
        /* ignore */
      }
    });
    const receiver = await ctx.newPage();
    const controller = await ctx.newPage();
    await receiver.goto(recv);
    await controller.goto(ctrl);
    await connectController(controller, 'local');
    await expect(controller.locator('#online-state')).toContainText('在線', { timeout: 20000 });
    await fillControllerDevField(controller, 'fld-no', '9401');
    await selectControllerDevField(controller, 'fld-status', 'ready');
    await clickControllerDevButton(controller, 'btn-add-ticket');
    await expect(receiver.locator('.rcv-ready .rcv-num', { hasText: '9401' })).toBeVisible({
      timeout: 15000,
    });
    await openNetZone(controller);
    await clickControllerDevButton(controller, 'btn-offline');
    await expect(receiver.locator('.rcv-ready .rcv-num', { hasText: '9401' })).toBeVisible();
    await assertGuestBoardHasNoConnectionUi(receiver);
    await ctx.close();
  });

  test('auth 401 keeps board visible without setup gate', async ({ browser }) => {
    const { base } = urlsForMode('local');
    const recv =
      `${base}/receiver-demo/?mode=cloud&store=zz-qa-store-a&device=stb-01`;
    const ctx = await browser.newContext({ deviceScaleFactor: 1 });
    await ctx.addInitScript(cloudSettingsInitScript());
    const receiver = await ctx.newPage();
    await receiver.setViewportSize(VIEW);
    await receiver.route('**/devLogin', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'invalid_token', message: 'login expired, please sign in again' }),
      }),
    );
    await receiver.goto(recv);
    await expect(receiver.locator('[data-testid="rcv-setup-gate"]')).toBeHidden({ timeout: 10000 });
    await expect(receiver.locator('[data-testid="rcv-guest-stage"]')).toBeVisible();
    await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-auth-stopped', '1');
    await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-auth-debug-code', 'invalid_token');
    await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-auth-debug-status', '401');
    await assertBootNoDataBoard(receiver, { storeLabel: QA_E2E_STORE_LABEL });
    await assertGuestBoardHasNoConnectionUi(receiver);
    mkdirSync(COMMITTED_DIR, { recursive: true });
    await receiver.screenshot({
      path: join(COMMITTED_DIR, 'board-boot-401-1920.png'),
      fullPage: false,
    });
    await receiver.screenshot({ path: `${ART}/board-boot-401-1920.png`, fullPage: false });
    await ctx.close();
  });

  test('auth 403 invalid_access_code keeps board visible without setup gate', async ({ browser }) => {
    const { base } = urlsForMode('local');
    const recv =
      `${base}/receiver-demo/?mode=cloud&store=zz-qa-store-a&device=stb-01&testAuthRecheckMs=120000`;
    const ctx = await browser.newContext({ deviceScaleFactor: 1 });
    await ctx.addInitScript(cloudSettingsInitScript());
    const receiver = await ctx.newPage();
    let attempts = 0;
    await receiver.route('**/devLogin', (route) => {
      attempts += 1;
      route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'invalid_access_code', message: 'wrong access code' }),
      });
    });
    await receiver.goto(recv);
    await expect(receiver.locator('[data-testid="rcv-setup-gate"]')).toBeHidden({ timeout: 10000 });
    await expect(receiver.locator('[data-testid="rcv-guest-stage"]')).toBeVisible();
    await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-upload-stopped', '1');
    await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-auth-debug-code', 'invalid_access_code');
    await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-auth-debug-status', '403');
    await receiver.waitForTimeout(1500);
    expect(attempts).toBeLessThanOrEqual(2);
    await ctx.close();
  });

  test('auth 403 forbidden keeps board visible without setup gate', async ({ browser }) => {
    const { base } = urlsForMode('local');
    const recv =
      `${base}/receiver-demo/?mode=cloud&store=zz-qa-store-a&device=stb-01`;
    const ctx = await browser.newContext({ deviceScaleFactor: 1 });
    await ctx.addInitScript(cloudSettingsInitScript());
    const receiver = await ctx.newPage();
    await receiver.route('**/devLogin', (route) =>
      route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'forbidden', message: 'no permission for this store' }),
      }),
    );
    await receiver.goto(recv);
    await expect(receiver.locator('[data-testid="rcv-setup-gate"]')).toBeHidden({ timeout: 10000 });
    await expect(receiver.locator('[data-testid="rcv-guest-stage"]')).toBeVisible();
    await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-upload-stopped', '1');
    await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-auth-debug-code', 'forbidden');
    await expect(receiver.locator('#rcv-stage')).toHaveAttribute('data-auth-debug-status', '403');
    await assertBootNoDataBoard(receiver, { storeLabel: QA_E2E_STORE_LABEL });
    await assertGuestBoardHasNoConnectionUi(receiver);
    await ctx.close();
  });
});
