/**
 * UI-01 的页内路由（hash 路由，不引第三方 router）。
 * 8 个演示页面对应架构 §13.1 的前端路由；组件示例页为 `components/<slug>`。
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
  { id: 'outline', label: '大纲', icon: '纲' },
  { id: 'workspace', label: '工作台', icon: '写' },
  { id: 'stats', label: '统计', icon: '计' },
  { id: 'transfer', label: '导入导出', icon: '传' },
  { id: 'settings', label: '设置', icon: '设' },
  { id: 'components', label: '组件库', icon: '件' },
];

export function parseRoute(hash: string): { page: string; component?: string } {
  const raw = hash.replace(/^#\/?/u, '').replace(/\/+$/u, '');
  if (raw === '') return { page: 'works' };
  const [page, component] = raw.split('/');
  if (page === 'components' && component !== undefined) {
    return { page: 'components', component: component.toLowerCase() };
  }
  return { page: page ?? 'works' };
}

export function routeFor(page: string): string {
  return `#/${page}`;
}

export function titleFor(route: { page: string; component?: string }): string {
  if (route.page === 'components' && route.component !== undefined) {
    const name = COMPONENT_NAMES.find((item) => componentSlug(item) === route.component);
    return name === undefined ? '组件库' : `${name} 示例`;
  }
  return NAV_PAGES.find((item) => item.id === route.page)?.label ?? '作品库';
}

export function componentRoutes(): readonly string[] {
  return COMPONENT_NAMES.map((name) => `#/components/${componentSlug(name)}`);
}
