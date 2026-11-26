// Fails on an assertion, not a locator: the title element exists but the
// expected text is wrong. heal.js should refuse to touch this one.
const { test, expect } = require('@playwright/test');

test('products page title is wrong on purpose', async ({ page }) => {
  await page.goto('https://www.saucedemo.com');
  await page.locator('[data-test="username"]').fill('standard_user');
  await page.locator('[data-test="password"]').fill('secret_sauce');
  await page.locator('[data-test="login-button"]').click();
  await expect(page.locator('[data-test="title"]')).toHaveText('Productz');
});
