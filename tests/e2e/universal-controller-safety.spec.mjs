import { test, expect } from '@playwright/test';
import {
  E2E_CLOUD_STORE_ID,
  PORT_CLOUD,
  PORT_SITE,
  expandControllerZone,
  installBundledCloudRouteShim,
  isolatedCloudContext,
  resetCloudState,
  restartCloud,
  startSite,
} from './harness.mjs';

const BASE = `http://127.0.0.1:${PORT_SITE}`;

async function warmBoard(ctx, storeId) {
  const board = await ctx.newPage();
  await installBundledCloudRouteShim(board);
  await board.goto(`${BASE}/?mode=cloud&store=${storeId}`);
  await board.waitForFunction(() => Boolean(window.receiverCloud), { timeout: 30000 });
  return board;
}

test.describe('universal controller safety (fake-cloud)', () => {
  test.beforeAll(async () => {
    await restartCloud();
    await startSite();
  });

  test.beforeEach(async () => {
    await resetCloudState({ seedDevice: true });
  });

  test('scope 2: Pages-equivalent cold start — auth bootstrap store then list/connect', async ({
    browser,
  }) => {
    const ctx = await isolatedCloudContext(browser);
    await warmBoard(ctx, 'zz-qa-store-b');
    const page = await ctx.newPage();
    await installBundledCloudRouteShim(page);
    await page.goto(`${BASE}/controller/?mode=cloud`);
    const bootstrapId = await page.evaluate(() => {
      const U = window.QMS.Controller.UniversalStorePicker;
      const SL = window.QMS.Controller.StoreList;
      return U.resolveCloudAuthBootstrapStoreId({
        outboundStoreId: '',
        savedStore: '',
        isValidStoreIdFormat: function (id) {
          return SL.isValidStoreIdFormat(id);
        },
      });
    });
    expect(bootstrapId).toBe('zz-qa-store-a');
    await page.waitForSelector('#online-state[data-connected="1"]', { timeout: 60000 });
    await ctx.close();
  });

  test('scope 2: cold start uses auth bootstrap store for devLogin (not UI store)', async ({
    browser,
  }) => {
    const ctx = await isolatedCloudContext(browser);
    await warmBoard(ctx, E2E_CLOUD_STORE_ID);
    const page = await ctx.newPage();
    const devLoginBodies = [];
    await installBundledCloudRouteShim(page);
    page.on('request', (req) => {
      if (req.method() !== 'POST' || !req.url().includes('devLogin')) {
        return;
      }
      try {
        devLoginBodies.push(JSON.parse(req.postData() || '{}'));
      } catch {
        /* ignore */
      }
    });
    await page.goto(`${BASE}/controller/?mode=cloud`);
    await page.waitForSelector('#online-state[data-connected="1"]', { timeout: 60000 });
    expect(devLoginBodies.length).toBeGreaterThanOrEqual(1);
    expect(devLoginBodies[0].storeId).toBe('zz-qa-store-a');
    await ctx.close();
  });

  test('scope 1: invalid url store format — no preview embed, send blocked', async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await installBundledCloudRouteShim(page);
    await page.goto(`${BASE}/controller/?mode=cloud&store=s02050`);
    await page.waitForTimeout(4000);
    const src = (await page.locator('[data-testid="board-preview-iframe"]').getAttribute('src')) || '';
    expect(src === '' || src === 'about:blank').toBe(true);
    await expect(page.locator('[data-testid="btn-send-numbers"]')).toBeDisabled();
    await ctx.close();
  });

  test('scope 2+4: cold start without store — blank preview until list, then auto-connect', async ({
    browser,
  }) => {
    const ctx = await isolatedCloudContext(browser);
    await warmBoard(ctx, E2E_CLOUD_STORE_ID);
    const page = await ctx.newPage();
    let releaseListStores;
    const listStoresGate = new Promise((resolve) => {
      releaseListStores = resolve;
    });
    await installBundledCloudRouteShim(page);
    await page.route('https://asia-east1-milksha-qms-dev.cloudfunctions.net/listStores', async (route) => {
      await listStoresGate;
      const req = route.request();
      const headers = { ...req.headers() };
      delete headers.host;
      const proxyUrl = `http://127.0.0.1:${PORT_CLOUD}/fn/milksha-qms-dev/asia-east1/listStores`;
      const res = await fetch(proxyUrl, {
        method: req.method(),
        headers,
        body: req.postDataBuffer(),
      });
      const body = Buffer.from(await res.arrayBuffer());
      const outHeaders = {};
      res.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      await route.fulfill({ status: res.status, headers: outHeaders, body });
    });
    await page.goto(`${BASE}/controller/?mode=cloud`);
    await expect(page.locator('[data-testid="btn-send-numbers"]')).toBeDisabled();
    const earlySrc =
      (await page.locator('[data-testid="board-preview-iframe"]').getAttribute('src')) || '';
    expect(earlySrc === '' || earlySrc === 'about:blank').toBe(true);
    releaseListStores();
    await page.waitForSelector('#online-state[data-connected="1"]', { timeout: 60000 });
    const lateSrc =
      (await page.locator('[data-testid="board-preview-iframe"]').getAttribute('src')) || '';
    expect(lateSrc).toContain(E2E_CLOUD_STORE_ID);
    await ctx.close();
  });

  test('scope 4: listStores failure stays disconnected; retry list then connects', async ({
    browser,
  }) => {
    const ctx = await isolatedCloudContext(browser);
    await warmBoard(ctx, E2E_CLOUD_STORE_ID);
    const page = await ctx.newPage();
    let failList = true;
    await installBundledCloudRouteShim(page);
    await page.route('**/listStores', async (route) => {
      if (failList) {
        failList = false;
        await route.fulfill({ status: 503, body: 'down' });
        return;
      }
      await route.continue();
    });
    await page.goto(`${BASE}/controller/?mode=cloud`);
    await page.waitForTimeout(5000);
    await expect(page.locator('#online-state[data-connected="1"]')).toHaveCount(0);
    await ctx.close();

    const ctxRecover = await isolatedCloudContext(browser);
    await warmBoard(ctxRecover, E2E_CLOUD_STORE_ID);
    const recover = await ctxRecover.newPage();
    await installBundledCloudRouteShim(recover);
    await recover.goto(`${BASE}/controller/?mode=cloud`);
    await recover.waitForSelector('#online-state[data-connected="1"]', { timeout: 60000 });
    await ctxRecover.close();
  });

  test('scope 4: boot performs single listStores fetch cycle', async ({ browser }) => {
    const ctx = await isolatedCloudContext(browser);
    await warmBoard(ctx, E2E_CLOUD_STORE_ID);
    const page = await ctx.newPage();
    await installBundledCloudRouteShim(page);
    await page.goto(`${BASE}/controller/?mode=cloud&store=${E2E_CLOUD_STORE_ID}`);
    await page.waitForSelector('#online-state[data-connected="1"]', { timeout: 60000 });
    await page.waitForTimeout(1500);
    const countRes = await fetch(`http://127.0.0.1:${PORT_CLOUD}/test/listStoresCount`);
    const countJson = await countRes.json();
    expect(countJson.count).toBeGreaterThanOrEqual(1);
    expect(countJson.count).toBeLessThanOrEqual(3);
    await ctx.close();
  });

  for (const blocked of ['c030020', 's120030', 'a17']) {
    test(`scope 1: blocked url ${blocked} with saved store — banner, locked menu, no preview, no send`, async ({
      browser,
    }) => {
      const ctx = await browser.newContext();
      await ctx.addInitScript(() => {
        try {
          localStorage.setItem('milksha:controller:universal-last-store', 'zz-qa-store-a');
        } catch {
          /* ignore */
        }
      });
      const page = await ctx.newPage();
      await installBundledCloudRouteShim(page);
      await page.goto(`${BASE}/controller/?mode=cloud&store=${blocked}`);
      await page.waitForTimeout(3000);
      const banner = page.locator('[data-testid="store-not-allowed-banner"]');
      await expect(banner).toBeVisible({ timeout: 20000 });
      await expect(banner).toContainText('通用控制端');
      await expect(banner).not.toContainText('請先選擇門市');
      const src = (await page.locator('[data-testid="board-preview-iframe"]').getAttribute('src')) || '';
      expect(src === '' || src === 'about:blank').toBe(true);
      await expect(page.locator('[data-testid="btn-send-numbers"]')).toBeDisabled();
      await expect(page.locator('[data-testid="store-combobox"]')).toHaveAttribute(
        'data-url-store-blocked',
        '1',
      );
      await page.locator('[data-testid="store-combobox-trigger"]').click({ force: true });
      await expect(page.locator('[data-testid="store-combobox-list"]')).toBeHidden();
      await expect(page.locator('#btn-connect')).toBeDisabled();
      await page.evaluate(() => {
        window.__controller.getUniversalStoreHost().openStoreMenu();
      });
      await expect(page.locator('[data-testid="store-combobox-list"]')).toBeHidden();
      await ctx.close();
    });
  }

  test('scope 4: manual custom input blank shows format error not blocked message', async ({
    browser,
  }) => {
    const ctx = await isolatedCloudContext(browser);
    await warmBoard(ctx, E2E_CLOUD_STORE_ID);
    const page = await ctx.newPage();
    await installBundledCloudRouteShim(page);
    await page.goto(`${BASE}/controller/?mode=cloud&store=${E2E_CLOUD_STORE_ID}`);
    await page.waitForSelector('#online-state[data-connected="1"]', { timeout: 60000 });
    await page.locator('[data-testid="store-combobox-trigger"]').click();
    await page.locator('[data-testid="store-option-custom"]').click();
    await page.locator('[data-testid="btn-custom-submit"]').click();
    const err = page.locator('[data-testid="store-custom-error"]');
    await expect(err).toBeVisible();
    await expect(err).toContainText('格式');
    await expect(err).not.toContainText('通用控制端');
    await ctx.close();
  });

  test('scope 3+5: switch store syncs URL, reload keeps new store, devCommand storeId follows', async ({
    browser,
  }) => {
    test.setTimeout(120000);
    const ctx = await isolatedCloudContext(browser);
    await warmBoard(ctx, 'zz-qa-store-a');
    await warmBoard(ctx, 'zz-qa-store-b');
    const page = await ctx.newPage();
    const devCommandStoreIds = [];
    await installBundledCloudRouteShim(page);
    await page.route('**/devCommand', async (route) => {
      try {
        const body = JSON.parse(route.request().postData() || '{}');
        if (body.storeId) {
          devCommandStoreIds.push(String(body.storeId));
        }
      } catch {
        /* ignore */
      }
      await route.continue();
    });
    await page.goto(`${BASE}/controller/?mode=cloud&store=zz-qa-store-a`);
    await page.waitForSelector('#online-state[data-connected="1"]', { timeout: 60000 });
    await expandControllerZone(page, 'sec-connect');
    await page.locator('[data-testid="store-combobox-trigger"]').click();
    await page.locator('[data-testid="store-option-zz-qa-store-b"]').click();
    await page.locator('[data-testid="btn-switch-confirm"]').click();
    await expect(page.locator('#online-state')).toContainText('在線', { timeout: 60000 });
    const previewSrc =
      (await page.locator('[data-testid="board-preview-iframe"]').getAttribute('src')) || '';
    expect(previewSrc).toContain('zz-qa-store-b');
    await expect(page.locator('[data-testid="btn-send-numbers"]')).toBeEnabled({ timeout: 30000 });
    await page.locator('[data-testid="btn-send-numbers"]').click();
    await page.waitForTimeout(2000);
    expect(devCommandStoreIds.length).toBeGreaterThanOrEqual(1);
    expect(devCommandStoreIds[devCommandStoreIds.length - 1]).toBe('zz-qa-store-b');
    await expect(page).toHaveURL(/store=zz-qa-store-b/);
    await page.reload();
    await page.waitForSelector('#online-state[data-connected="1"]', { timeout: 60000 });
    const committedAfterReload = await page.evaluate(() =>
      window.__controller.getUniversalStoreHost().getCommittedStoreId(),
    );
    expect(committedAfterReload).toBe('zz-qa-store-b');
    const previewAfterReload =
      (await page.locator('[data-testid="board-preview-iframe"]').getAttribute('src')) || '';
    expect(previewAfterReload).toContain('zz-qa-store-b');
    await ctx.close();
  });

  test('scope 3: cancel store switch keeps original store and localStorage', async ({ browser }) => {
    const ctx = await isolatedCloudContext(browser);
    await warmBoard(ctx, 'zz-qa-store-a');
    await warmBoard(ctx, 'zz-qa-store-b');
    const page = await ctx.newPage();
    await installBundledCloudRouteShim(page);
    await page.goto(`${BASE}/controller/?mode=cloud&store=zz-qa-store-a`);
    await page.waitForSelector('#online-state[data-connected="1"]', { timeout: 60000 });
    await page.evaluate(() =>
      localStorage.setItem('milksha:controller:universal-last-store', 'zz-qa-store-a'),
    );
    await page.locator('[data-testid="store-combobox-trigger"]').click();
    await page.locator('[data-testid="store-option-zz-qa-store-b"]').click();
    await page.locator('[data-testid="btn-switch-cancel"]').click();
    const committed = await page.evaluate(() =>
      window.__controller.getUniversalStoreHost().getCommittedStoreId(),
    );
    expect(committed).toBe('zz-qa-store-a');
    const saved = await page.evaluate(() =>
      localStorage.getItem('milksha:controller:universal-last-store'),
    );
    expect(saved).toBe('zz-qa-store-a');
    await expect(page).toHaveURL(/store=zz-qa-store-a/);
    await ctx.close();
  });

  test('scope 4: manual off-list store shows 看板尚未連線 badge after confirm', async ({
    browser,
  }) => {
    const ctx = await isolatedCloudContext(browser);
    await warmBoard(ctx, E2E_CLOUD_STORE_ID);
    const page = await ctx.newPage();
    await installBundledCloudRouteShim(page);
    await page.goto(`${BASE}/controller/?mode=cloud&store=${E2E_CLOUD_STORE_ID}`);
    await page.waitForSelector('#online-state[data-connected="1"]', { timeout: 60000 });
    await page.locator('[data-testid="store-combobox-trigger"]').click();
    await page.locator('[data-testid="store-option-custom"]').click();
    await page.locator('[data-testid="fld-custom-store-id"]').fill('s020501');
    await page.locator('[data-testid="btn-custom-submit"]').click();
    await page.locator('[data-testid="btn-switch-confirm"]').click();
    await expect(page.locator('[data-testid="hero-board-offline"]')).toBeVisible();
    await expect(page.locator('[data-testid="hero-board-offline"]')).toContainText('看板尚未連線');
    await ctx.close();
  });

  test('store list poll does not replace custom manual input panel', async ({ browser }) => {
    test.setTimeout(120000);
    const ctx = await isolatedCloudContext(browser);
    await warmBoard(ctx, E2E_CLOUD_STORE_ID);
    const page = await ctx.newPage();
    await installBundledCloudRouteShim(page);
    await page.goto(
      `${BASE}/controller/?mode=cloud&store=${E2E_CLOUD_STORE_ID}&testStoreListPollMs=1500`,
    );
    await page.waitForSelector('#online-state[data-connected="1"]', { timeout: 60000 });
    await page.locator('[data-testid="store-combobox-trigger"]').click();
    await page.locator('[data-testid="store-option-custom"]').click();
    const customInput = page.locator('[data-testid="fld-custom-store-id"]');
    await customInput.fill('s020501', { force: true });
    await page.waitForTimeout(5000);
    await expect(page.locator('[data-testid="fld-custom-store-id"]')).toHaveValue('s020501');
    await ctx.close();
  });

  test('local mode shows legacy store select visible', async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`${BASE}/controller/?mode=local`);
    await expect(page.locator('[data-testid="fld-store"]')).toBeVisible();
    await expect(page.locator('[data-testid="store-combobox"]')).toBeHidden();
    await ctx.close();
  });
});