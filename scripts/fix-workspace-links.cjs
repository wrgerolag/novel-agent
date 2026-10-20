#!/usr/bin/env node
/**
 * 工作区链接修复脚本（仅 Windows 需要；幂等，可反复运行）。
 *
 * 背景（2026-10-20 实测）：本机 pnpm 12.11.2 的原生链接器（@pnpm/exe.win32-x64）
 * 在 hoisted / isolated 两种布局下都**静默跳过**重解析点（junction/符号链接）创建：
 *   - npm 依赖（typescript/react/...）在 hoisted 布局下以真实文件落盘 ✔
 *   - 但 workspace 链接（node_modules/@novel/*）与包级 .bin 的目标链接全部缺失，
 *     只剩空的作用域目录和指向不存在路径的 .bin 残留 shim，退出码仍为 0。
 * 直接用 node 的 fs.symlinkSync(..., 'junction') 创建 junction 实测正常，
 * 故由本脚本在每次 install 之后补齐 pnpm 未创建的链接。
 *
 * 做两件事（幂等，已存在即跳过）：
 *   1. 为所有被声明的 `@novel/<pkg>` 依赖，在根 node_modules/@novel/ 下建 junction，
 *      指向对应 workspace 包目录（node 解析自各包向上遍历即可命中，勿需逐包建链）。
 *   2. 修复 hoisted 切换前残留的包级 node_modules/.bin shim：shim 内容中存在
 *      `../<pkg>/bin/<file>` 形态的旧目标；为这些 <pkg> 在包级 node_modules 建指向
 *      根 hoisted 副本的 junction，使残留 shim 恢复可用。
 *
 * 本脚本只创建链接、不删除任何文件；非 Windows 平台直接跳过。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const rootNodeModules = path.join(root, 'node_modules');

/** workspace 包目录（与 pnpm-workspace.yaml 的 apps/* + packages/* 对应）。 */
const workspaceDirs = [
  'apps/desktop',
  'packages/ai-engine',
  'packages/core-domain',
  'packages/e2e',
  'packages/eval',
  'packages/prompt-kit',
  'packages/server',
  'packages/shared-types',
  'packages/storage',
  'packages/ui',
];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** @novel/<short> -> workspace 包绝对目录（以各包 package.json 的 name 为准）。 */
function resolveWorkspaceDir(packageName) {
  for (const rel of workspaceDirs) {
    const manifest = readJson(path.join(root, rel, 'package.json'));
    if (manifest && manifest.name === packageName) {
      return path.join(root, rel);
    }
  }
  return null;
}

function ensureJunction(linkPath, target, created, failures) {
  if (fs.existsSync(linkPath)) {
    return; // 已存在（含已修好）：幂等跳过
  }
  try {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(target, linkPath, 'junction');
    created.push(path.relative(root, linkPath));
  } catch (error) {
    failures.push(`${path.relative(root, linkPath)}: ${error.message}`);
  }
}

function main() {
  if (process.platform !== 'win32') {
    process.stdout.write('[fix-workspace-links] 非 Windows 平台，无需修复\n');
    return;
  }
  if (!fs.existsSync(rootNodeModules)) {
    process.stdout.write('[fix-workspace-links] node_modules 不存在，跳过（尚未 install）\n');
    return;
  }

  const created = [];
  const failures = [];

  // 1) 根 node_modules/@novel/<pkg> junction（覆盖所有被依赖的 workspace 包）。
  const needed = new Set();
  for (const rel of ['.', ...workspaceDirs]) {
    const manifest = readJson(path.join(root, rel, 'package.json'));
    if (!manifest) continue;
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const name of Object.keys(manifest[field] || {})) {
        if (name.startsWith('@novel/')) needed.add(name);
      }
    }
  }
  for (const name of needed) {
    const target = resolveWorkspaceDir(name);
    if (!target) {
      failures.push(`${name}: 找不到对应 workspace 目录`);
      continue;
    }
    ensureJunction(path.join(rootNodeModules, name), target, created, failures);
  }

  // 2) 修复残留的 .bin shim（root 与各 workspace 包）。shim 的 exec 目标有两类形态：
  //    形态 A（包级链接）：`../<pkg>/...`（如 ../typescript/bin/tsc、../vitest/vitest.mjs）
  //      → 在 <pkgdir>/node_modules/<pkg> 建指向根 hoisted 副本的 junction
  //    形态 B（虚拟仓库 slot）：`node_modules/.pnpm/<slot>/node_modules/<pkg>/...`
  //      → 在 root/node_modules/.pnpm/<slot>/node_modules/<pkg> 建指向根副本的 junction
  //    （sh/cmd/ps1 三种 shim 格式的 exec 目标均为上述形态之一。）
  // 路径分隔符类（兼容 Windows 反斜杠与 POSIX 斜杠）；
  // S 用于“匹配一个分隔符”，SC 用于嵌在字符类内部（如 [^SC]）。
  const S = '[\\\\/]';
  const SC = '\\\\/';
  const shimRelRe = /\.\.[\\/]([A-Za-z0-9@][A-Za-z0-9._-]*)[\\/]/;
  const shimSlotRe = new RegExp(
    'node_modules' + S + '\\.pnpm' + S + '([^' + SC + ']+)' + S +
      'node_modules' + S + '([A-Za-z0-9@][A-Za-z0-9._-]*)' + S,
    'g',
  );
  const binDirs = [
    path.join(rootNodeModules, '.bin'),
    ...workspaceDirs.map((rel) => path.join(root, rel, 'node_modules', '.bin')),
  ];
  for (const binDir of binDirs) {
    if (!fs.existsSync(binDir)) continue;
    const relPkgNames = new Set(); // 形态 A 的包名
    const slotTargets = new Set(); // 形态 B 的 `<slot>\n<pkg>` 组合键
    for (const entry of fs.readdirSync(binDir)) {
      let content;
      try {
        content = fs.readFileSync(path.join(binDir, entry), 'utf8');
      } catch {
        continue;
      }
      const relMatch = shimRelRe.exec(content);
      if (relMatch) relPkgNames.add(relMatch[1]);
      for (const slotMatch of content.matchAll(shimSlotRe)) {
        slotTargets.add(`${slotMatch[1]}\u0000${slotMatch[2]}`);
      }
    }
    // 形态 A：<bindir 所属 node_modules>/<pkg> -> root/node_modules/<pkg>
    const ownerNodeModules = path.dirname(binDir);
    for (const tool of relPkgNames) {
      const rootTarget = path.join(rootNodeModules, tool);
      if (!fs.existsSync(rootTarget)) continue; // 根上没有 hoisted 副本则无从修起
      ensureJunction(path.join(ownerNodeModules, tool), rootTarget, created, failures);
    }
    // 形态 B：root/node_modules/.pnpm/<slot>/node_modules/<pkg> -> root/node_modules/<pkg>
    for (const key of slotTargets) {
      const [slot, tool] = key.split('\u0000');
      const rootTarget = path.join(rootNodeModules, tool);
      if (!fs.existsSync(rootTarget)) continue;
      ensureJunction(
        path.join(rootNodeModules, '.pnpm', slot, 'node_modules', tool),
        rootTarget,
        created,
        failures,
      );
    }
  }

  if (created.length > 0) {
    process.stdout.write(`[fix-workspace-links] 已创建 ${created.length} 个 junction:\n`);
    for (const item of created) process.stdout.write(`  + ${item}\n`);
  } else {
    process.stdout.write('[fix-workspace-links] 无需修复\n');
  }
  if (failures.length > 0) {
    process.stdout.write(`[fix-workspace-links] ${failures.length} 个失败（不影响 install 退出码）:\n`);
    for (const item of failures) process.stdout.write(`  ! ${item}\n`);
  }
}

main();
