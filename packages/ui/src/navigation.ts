/**
 * UI 的页内路由（hash 路由，不引第三方 router）。
 *
 * 8 个演示页 + `works/new`（5 步向导）+ `works/:id/import` + `import`（旧稿导入）
 * + `refs`（参考书总览）+ `components/<slug>`（13 个组件示例）。
 */
'use strict';

import { COMPONENT_NAMES, componentSlug } from './components';

export interface NavPage {
  readonly id: string;
  readonly label: string;
  readonly icon: string;
}

export const NAV_PAGES: readonly NavPage[] = [
  { id: 'works', label: '作品库', icon: '书' },
  { id: 'archive', label: '档案', icon: '档' },
  { id: 'bible', label: '设定', icon: '典' },
  { id: 'outline', label: '大纲', icon: '纲' },
  { id: 'refs', label: '参考书', icon: '参' },
  { id: 'workspace', label: '工作台', icon: '写' },
  { id: 'materials', label: '素材库', icon: '素' },
  { id: 'stats', label: '统计', icon: '计' },
  { id: 'transfer', label: '导入导出', icon: '传' },
  { id: 'settings', label: '设置', icon: '设' },
  // 组件库（#/components）不再占主导航：开发演示页让出竖向空间（B1），
  // 路由保留，入口在「设置 → 组件库」。
];

export interface AppRoute {
  readonly page: string;
  readonly segments: readonly string[];
}

export function parseRoute(hash: string): AppRoute {
  const raw = hash.replace(/^#\/?/u, '').replace(/\/+$/u, '');
  if (raw === '') return { page: 'works', segments: [] };
  const parts = raw.split('/').filter((part) => part !== '');
  return { page: parts[0] ?? 'works', segments: parts.slice(1) };
}

export function routeFor(page: string): string {
  return `#/${page}`;
}

export function titleFor(route: AppRoute): string {
  if (route.page === 'works' && route.segments[0] === 'new') return '新建作品';
  if (route.page === 'works' && route.segments[1] === 'import') return '导入旧稿';
  if (route.page === 'works' && route.segments[1] === 'archive') return '档案';
  if (route.page === 'works' && route.segments[1] === 'outline') return '大纲';
  if (route.page === 'works' && route.segments[1] === 'workspace') return '工作台';
  if (route.page === 'works' && route.segments[1] === 'read') return '通读';
  // 续写与仿写是两个地址、两条流程：`extend` 是续写，`extend/imitation` 是仿写。
  if (route.page === 'works' && route.segments[1] === 'extend') {
    return route.segments[2] === 'imitation' ? '仿写' : '续写';
  }
  if (route.page === 'works' && route.segments[1] === 'blind-review') return '盲评';
  if (route.page === 'import') return '导入旧稿';
  if (route.page === 'components' && route.segments[0] !== undefined) {
    const name = COMPONENT_NAMES.find((item) => componentSlug(item) === route.segments[0]);
    return name === undefined ? '组件库' : `${name} 示例`;
  }
  return NAV_PAGES.find((item) => item.id === route.page)?.label ?? '作品库';
}

export function componentRoutes(): readonly string[] {
  return COMPONENT_NAMES.map((name) => `#/components/${componentSlug(name)}`);
}
