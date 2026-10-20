/**
 * Electron 桌面壳（架构 §4；S3 展开：src/main.ts 主进程 + src/service-host.ts
 * 服务宿主 + electron-builder.yml 打包配置 + bundle-pg-redis 便携运行时）。
 *
 * 骨架期仅占位，保证 `apps/*` workspace 可被 pnpm 解析。
 */
export const DESKTOP_PACKAGE = 'novel-desktop' as const;
