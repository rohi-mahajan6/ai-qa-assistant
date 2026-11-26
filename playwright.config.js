const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: 'tests',
  timeout: 30_000,
  retries: 0, // heal.js handles failures; built-in retries would hide them
  reporter: [['list']],
  use: {
    headless: true,
    // Fail a missing element after 10s instead of waiting out the whole test.
    actionTimeout: 10_000,
    trace: 'retain-on-failure',
  },
});
