// Broken on purpose: the login button's id used to be "login-button-old".
// Copy it into tests/ and run heal.js on it to see the healing work.
const { test, expect } = require('@playwright/test');

test('login with an outdated button id', async ({ page }) => {
  await page.goto('https://www.saucedemo.com');
  await page.locator('[data-test="username"]').fill('standard_user');
  await page.locator('[data-test="password"]').fill('secret_sauce');
  await page.locator('#login-button-old').click();
  await expect(page.locator('[data-test="title"]')).toHaveText('Products');
});
