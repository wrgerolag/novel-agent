/**
 * Playwright 场景包（架构 §3.2：仅测试，不参与生产依赖图）。
 *
 * 骨架期占位：specs/{library,import,archive,outline,workspace,pause-resume,
 * version-rollback,settings-purity,export}.spec.ts 与 fixtures/ 在 S1-QA-02 展开；
 * 根 playwright.config.ts 已固定 www 5173 / server 7801 / NOVEL_FAKE_MODEL=1。
 */
export const E2E_PACKAGE = 'novel-e2e' as const;
