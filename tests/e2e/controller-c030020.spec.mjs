import { test, expect } from '@playwright/test';
import { freshContext, PORT_SITE, expandControllerZone } from './harness.mjs';

const BASE = `http://127.0.0.1:${PORT_SITE}`;

test('universal controller blocks legacy c030020 and uses enabled QA store link', async ({ browser }) => {
  const ctx = await freshContext(browser);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/controller/?store=c030020&mode=cloud&noCloudWarm=1`);
  await page.waitForSelector('[data-testid="current-store-id"]', { timeout: 15000 });
  const values = await page.locator('#fld-store option').evaluateAll((opts) =>
    opts.map((o) => o.value),
  );
  expect(values.includes('c030020')).toBe(false);
  const banner = page.locator('[data-testid="store-not-allowed-banner"]');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('通用控制端');
  const active = await page.locator('[data-testid="current-store-id"]').textContent();
  expect(active).not.toBe('c030020');
  await page.goto(`${BASE}/controller/?store=zz-qa-store-a&mode=cloud&noCloudWarm=1`);
  await page.waitForSelector('[data-testid="current-store-id"]', { timeout: 15000 });
  await expect(page.locator('[data-testid="current-store-id"]')).toHaveText('zz-qa-store-a');
  await expandControllerZone(page, 'sec-connect');
  await page.evaluate(() => {
    const block = document.getElementById('board-link-block');
    if (block) {
      block.hidden = false;
    }
    document.getElementById('btn-gen-board-link')?.click();
  });
  const url = await page.locator('[data-testid="fld-board-simple-url"]').inputValue();
  expect(url).toMatch(/\?store=zz-qa-store-a/);
  expect(url).not.toContain('receiver-demo');
  const preview = await page.locator('[data-testid="board-preview-iframe"]').getAttribute('src');
  expect(preview || '').toContain('store=zz-qa-store-a');
  await ctx.close();
});