/**
 * 桌面壳的「在文件夹中显示」的路径判定（纯函数，好测）。
 *
 * 渲染层传一个路径过来就让资源管理器打开，等于把本机文件系统暴露给界面。
 * 这里的收口条件是结构化的：必须是绝对路径、落在某个 `…/refs/library/` 目录下、
 * 文件名是「书名-8 位十六进制哈希」+ 参考书支持的扩展名。
 * 校验前先 `resolve`，`..` 穿越会在归一化后失去 `refs/library` 这对父目录。
 *
 * 为什么按结构判而不是「先问服务端要清单」：素材池的文件可能不在桌面壳自己的
 * 数据根下（源码版导入的 74 本就落在仓库的 `data/refs/library`），
 * 用数据根当白名单会把真书拒掉；而这一条规则同时挡住了任意路径。
 */
'use strict';

import { isAbsolute, resolve, sep } from 'node:path';

/** 参考书文件名：`书名-<sha256 前 8 位>.txt|docx|epub`（与 `refFileNameFor` 同一条规则）。 */
const REF_LIBRARY_NAME = /-[0-9a-f]{8}\.(txt|docx|epub)$/i;

function segmentsOf(path: string): string[] {
  return path.split(/[\\/]/u).filter((part) => part !== '');
}

/** 路径是否指向参考书库里的一本书（大小写不敏感，Windows 与 POSIX 都支持）。 */
export function isRefLibraryFile(candidate: string): boolean {
  if (candidate.trim() === '') return false;
  if (!isAbsolute(candidate)) return false;
  const absolute = resolve(candidate);
  const parts = segmentsOf(absolute);
  if (parts.length < 3) return false;
  const name = parts[parts.length - 1] ?? '';
  const parent = parts[parts.length - 2] ?? '';
  const grandParent = parts[parts.length - 3] ?? '';
  if (!REF_LIBRARY_NAME.test(name)) return false;
  return parent.toLowerCase() === 'library' && grandParent.toLowerCase() === 'refs';
}

/** 库目录本身（复制路径失败时给用户的兜底说明用）。 */
export function refLibraryDirOf(candidate: string): string {
  const absolute = resolve(candidate);
  const cut = absolute.lastIndexOf(sep);
  return cut < 0 ? absolute : absolute.slice(0, cut);
}
