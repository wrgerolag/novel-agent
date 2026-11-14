/**
 * 续写 / 仿写 的语义边界（P2-6）。
 *
 * 此前作品库一个按钮叫「续写/仿写」，点进去两个面板并排、却没说清二者区别：
 * 续写会把参考书**正文落地成前文章节**（同人/续作），仿写**不落地正文**、
 * 只借文风/结构/设定写自己的新故事。底层语义完全不同，一个按钮两种含义
 * 会让作者以为自己进的是同一条流程。
 *
 * 这两段判词在作品级入口与向导页复用，保证任何入口看到的口径一致。
 */
import type { ReactElement } from 'react';

export function SequelFlowIntro(): ReactElement {
  return (
    <div className="stack" data-testid="extend-flow-sequel">
      <div className="ui-rule"><span>续写 · 接着原书写（同人 / 续作）</span></div>
      <p className="muted" data-testid="extend-flow-sequel-hint">
        把参考书正文落地成本书的前文章节，再从后续章号接着写；适合续集、同人、补完结局。
      </p>
    </div>
  );
}

export function ImitationFlowIntro(): ReactElement {
  return (
    <div className="stack" data-testid="extend-flow-imitation">
      <div className="ui-rule"><span>仿写 · 借参考书写自己的新故事</span></div>
      <p className="muted" data-testid="extend-flow-imitation-hint">
        不落地原书正文，只借文风、结构、设定等某一维，写人物与情节都不同的新故事；先定融合方案，再生成大纲。
      </p>
    </div>
  );
}
