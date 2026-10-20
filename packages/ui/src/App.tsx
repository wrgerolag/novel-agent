import type { ReactElement } from 'react';
import type { NovelId } from '@novel/shared-types';

/**
 * 骨架期占位页（S1-UI-01 起接入真实路由与 design tokens）。
 *
 * 同时演示架构 §3.2 规则①：ui 只从 @novel/shared-types 取**类型**，
 * 不 import 任何其它 packages/*（由根 `pnpm verify` 断言）。
 */
export interface AppProps {
  /** 预创建工作 id（骨架期未使用，仅固定契约形状）。 */
  readonly workId?: NovelId;
}

export default function App({ workId }: AppProps = {}): ReactElement {
  // 骨架期显式消费入参，避免 noUnusedParameters 误报；S1-UI-01 起接入路由参数。
  void workId;

  return (
    <main className="app-skeleton">
      <h1>小说创作智能体</h1>
      <p>monorepo 骨架已就绪（S1-INF-01）；界面开发自 S1-UI-01 起。</p>
    </main>
  );
}
