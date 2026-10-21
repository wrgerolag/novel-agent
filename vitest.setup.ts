// React 18 的 act() 环境标记：jsdom 组件测试（packages/ui）需要，Node 测试无副作用。
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
