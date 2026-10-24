import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './browser',
  workers: 1,
  timeout: 30_000,
  use: { trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
  ],
});
