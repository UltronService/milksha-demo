import { test, expect } from '@playwright/test';
import {
  PORT_SITE,
  cloudControllerUrl,
  installBundledCloudRouteShim,
  isolatedCloudContext,
  resetCloudState,
  restartCloud,
  startSite,
} from './harness.mjs';

const BASE = `http://127.0.0.1:${PORT_SITE}`;

test.describe('universal controller safety (fake-cloud)', () => {
  test.beforeAll(async () => {
    await restartCloud();
    await startSite();
  });

  test.beforeEach(async () => {
    await resetCloudState({ seedDevice: true });
  });

  test('no store param: preview iframe stays blank; blocked url keeps banner', async ({ browser }) => {
    const ctx = await isolatedCloudContext(browser);
    const page = await ctx.newPage();
    await installBundledCloudRouteShim(page);
    await page.goto(`${BASE}/controller/?mode=cloud&noCloudWarm=1`);
    await page.waitForSelector('[data-testid="board-preview-empty"]', { timeout: 15000 });
    await expect(page.locator('[data-testid="board-preview-empty"]')).toBeVisible();
    const src = (await page.locator('[data-testid="board-preview-iframe"]').getAttribute('src')) || '';
    expect(src === '' || src === 'about:blank').toBe(true);
    expect(src).not.toMatch(/mode=cloud/);

    await page.goto(`${BASE}/controller/?mode=cloud&store=c030020&noCloudWarm=1`);
    await expect(page.locator('[data-testid="store-not-allowed-banner"]')).toBeVisible();
    await expect(page.locator('[data-testid="store-not-allowed-banner"]')).toContainText('通用控制端');
    const blockedSrc = (await page.locator('[data-testid="board-preview-iframe"]').getAttribute('src')) || '';
    expect(blockedSrc === '' || blockedSrc === 'about:blank').toBe(true);
    expect(blockedSrc).not.toContain('c030020');
    await ctx.close();
  });

  test('local mode shows legacy store select', async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`${BASE}/controller/?mode=local`);
    await expect(page.locator('[data-testid="fld-store"]')).toBeVisible();
    await expect(page.locator('[data-testid="store-combobox"]')).toBeHidden();
    await ctx.close();
  });
});