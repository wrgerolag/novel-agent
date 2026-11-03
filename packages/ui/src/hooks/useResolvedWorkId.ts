'use strict';

import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { isWorkBarred, onWorkMissing } from '../lib/work-lifetime';

/**
 * 有路由 workId 用它；否则用 lastWorkId，最后回退到作品库第一本。
 *
 * 三个来源都可能是**已删除作品的 id**（界面外删书、书签、前进/后退），
 * 所以被 `work-lifetime` 判定为不存在的 id 一律不采信，直接回落到作品库。
 */
export function useResolvedWorkId(workId?: string): { id: string; loading: boolean } {
  const stored = typeof localStorage === 'undefined' ? null : localStorage.getItem('novel:lastWorkId');
  const initial = workId ?? stored ?? '';
  const [id, setId] = useState(isWorkBarred(initial) ? '' : initial);
  const [loading, setLoading] = useState(workId === undefined && stored === null);

  useEffect(() => {
    if (workId !== undefined && !isWorkBarred(workId)) {
      setId(workId);
      setLoading(false);
      return;
    }
    if (id !== '' && !isWorkBarred(id)) {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    void api.listWorks()
      .then((result) => {
        if (!alive) return;
        setId(result.items.find((item) => !isWorkBarred(item.id))?.id ?? '');
        setLoading(false);
      })
      .catch(() => {
        if (alive) {
          setId('');
          setLoading(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [workId, id]);

  useEffect(
    () =>
      onWorkMissing((missingId) => {
        if (missingId !== id && missingId !== workId) return;
        // 置空即触发上面的回落：换到作品库里第一本真实存在的，报错条随之消失。
        setId('');
        setLoading(true);
      }),
    [id, workId],
  );

  useEffect(() => {
    if (id !== '') localStorage.setItem('novel:lastWorkId', id);
  }, [id]);

  return { id, loading };
}
