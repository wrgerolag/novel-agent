import { useEffect, useRef, useState } from 'react';
import { api, type RefItem } from '../api/client';

/**
 * 参考书勾选状态（生成/修订共用）：
 * - 默认选中「参与融合且 ready」的书；
 * - 每个 workId 只初始化一次，用户取消后不会被重新勾上；
 * - 加载失败按空列表处理，不阻断生成（纯提示词也能生成）。
 */
export function useReferenceSelection(workId: string): {
  readonly refs: readonly RefItem[];
  readonly selectedRefIds: readonly string[];
  readonly toggleRef: (refId: string) => void;
} {
  const [refs, setRefs] = useState<readonly RefItem[]>([]);
  const [selectedRefIds, setSelectedRefIds] = useState<readonly string[]>([]);
  const initialized = useRef(false);

  useEffect(() => {
    initialized.current = false;
    setRefs([]);
    setSelectedRefIds([]);
  }, [workId]);

  useEffect(() => {
    let active = true;
    api.listRefs(workId)
      .then((result) => {
        if (!active) return;
        setRefs(result.items);
        if (!initialized.current) {
          initialized.current = true;
          setSelectedRefIds(
            result.items
              .filter((ref) => ref.participate && ref.status === 'ready')
              .map((ref) => ref.id),
          );
        }
      })
      .catch(() => {
        if (active) setRefs([]);
      });
    return () => {
      active = false;
    };
  }, [workId]);

  const toggleRef = (refId: string): void => {
    setSelectedRefIds((current) =>
      current.includes(refId) ? current.filter((item) => item !== refId) : [...current, refId],
    );
  };

  return { refs, selectedRefIds, toggleRef };
}
