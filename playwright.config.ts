import { defineConfig, devices } from '@playwright/test';

/**
 * E2E 最小可存根（架构设计 §4；详细配置归 S1-QA-02）。
 *
 * 固定口径：
 * - www（ui dev server）: http://127.0.0.1:5173
 * - server            : http://127.0.0.1:7801
 * - NOVEL_FAKE_MODEL=1：E2E 全程不发起真实模型调用（断言真实网络 0 次）
 */
export default defineConfig({
  testDir: 'packages/e2e/specs',
  timeout: 30_000,
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [['line']] : [['list']],
  use: {
    baseURL: 'http://127.0.0.1:5173',
    trace: 'on-first-retry',
    video: 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: 'pnpm --filter @novel/ui dev',
      url: 'http://127.0.0.1:5173',
      reuseExistingServer: !process.env.CI,
      stdout: 'pipe',
    },
    {
      command: 'pnpm --filter @novel/server dev',
      url: 'http://127.0.0.1:7801',
      reuseExistingServer: !process.env.CI,
      env: { NOVEL_FAKE_MODEL: '1' },
      stdout: 'pipe',
    },
  ],
});
