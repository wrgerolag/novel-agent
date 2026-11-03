import type { ReactElement } from 'react';
import type { RefItem } from '../api/client';
import { Chip } from '../components';

/** 生成/修订共用的参考书勾选器；只负责展示与回调，状态在 useReferenceSelection。 */
export function ReferencePicker({
  refs,
  selectedRefIds,
  onToggle,
  disabled = false,
}: {
  readonly refs: readonly RefItem[];
  readonly selectedRefIds: readonly string[];
  readonly onToggle: (refId: string) => void;
  readonly disabled?: boolean;
}): ReactElement {
  if (refs.length === 0) {
    return <p className="muted">本作品还没有挂载参考书；本次只按提示词生成。</p>;
  }
  return (
    <div className="row" role="group" aria-label="选择本次使用的参考书">
      {refs.map((ref) => {
        const selected = selectedRefIds.includes(ref.id);
        const unavailable = disabled || ref.status !== 'ready';
        return (
          <Chip
            key={ref.id}
            selected={selected}
            tone={selected ? 'green' : 'accent'}
            onClick={() => onToggle(ref.id)}
            disabled={unavailable}
            title={
              ref.status !== 'ready'
                ? `${ref.title}（${ref.status}，暂不可用）`
                : ref.participate
                  ? `${ref.title}（参与融合）`
                  : `${ref.title}（未参与融合）`
            }
          >
            {ref.title}
          </Chip>
        );
      })}
    </div>
  );
}
