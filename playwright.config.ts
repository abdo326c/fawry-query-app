import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'on-first-retry'
  },
  projects: [
    {
      name: 'chromium',
      // PLAYWRIGHT_CHANNEL=msedge uses the installed Edge instead of Playwright's own Chromium.
      use: { ...devices['Desktop Chrome'], channel: process.env.PLAYWRIGHT_CHANNEL || undefined }
    }
  ],
  webServer: [
    {
      command: 'npm run preview -- --port 4173 --strictPort --host 127.0.0.1',
      url: 'http://127.0.0.1:4173',
      reuseExistingServer: !process.env.CI,
      timeout: 30000
    },
    {
      // Real api/ functions on a temporary database; always a new one, never a server left running.
      command: 'node e2e/test-server.mjs',
      url: 'http://127.0.0.1:4174',
      reuseExistingServer: false,
      timeout: 30000
    }
  ]
});
