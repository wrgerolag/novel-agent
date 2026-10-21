'use strict';

import { useEffect, useState } from 'react';
import { api } from '../api/client';

/** 有路由 workId 用它；否则用 lastWorkId，最后回退到作品库第一本。 */
export function useResolvedWorkId(workId?: string): { id: string; loading: boolean } {
  const stored = typeof localStorage === 'undefined' ? null : localStorage.getItem('novel:lastWorkId');
  const [id, setId] = useState(workId ?? stored ?? '');
  const [loading, setLoading] = useState(workId === undefined && stored === null);

  useEffect(() => {
    if (workId !== undefined) {
      setId(workId);
      setLoading(false);
      return;
    }
    if (id !== '') {
      setLoading(false);
      return;
    }
    let alive = true;
    void api.listWorks()
      .then((result) => {
        if (!alive) return;
        setId(result.items[0]?.id ?? '');
        setLoading(false);
      })
      .catch(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [workId, id]);

  useEffect(() => {
    if (id !== '') localStorage.setItem('novel:lastWorkId', id);
  }, [id]);

  return { id, loading };
}
