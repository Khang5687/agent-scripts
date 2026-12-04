import { useRpc } from '@getpaseo/plugin/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { detailRpc, localDay, type Snapshot, snapshotRpc, type Task } from '../shared/tasks';

// One snapshot of Home per host installation, shared by the Tasks row and the Tasks screen through
// the installation's query client. Writes patch it at once, then reload it from Home.

const REFRESH_MS = 60_000;
export const SNAPSHOT_KEY = ['tasks', 'snapshot'] as const;
export const detailKey = (id: string) => ['tasks', 'detail', id] as const;

export function useSnapshot() {
  const load = useRpc(snapshotRpc);
  return useQuery({ queryKey: SNAPSHOT_KEY, queryFn: () => load({}), refetchInterval: REFRESH_MS, staleTime: 10_000 });
}

export function useDetail(id: string | null) {
  const load = useRpc(detailRpc);
  return useQuery({ queryKey: detailKey(id ?? ''), queryFn: () => load({ id: id! }), enabled: !!id });
}

/** Edits the cached snapshot in place, so a tick or a dismiss shows before Home answers. */
export function usePatchSnapshot() {
  const queries = useQueryClient();
  return (change: (tasks: Task[]) => Task[]) => {
    queries.setQueryData<Snapshot>(SNAPSHOT_KEY, old => (old ? { ...old, tasks: change(old.tasks) } : old));
  };
}

export function useReload() {
  const queries = useQueryClient();
  return () => queries.invalidateQueries({ queryKey: ['tasks'] });
}

/** Today's date on this device; moves at midnight while the screen stays open. */
export function useToday(): string {
  const [today, setToday] = useState(() => localDay(new Date()));
  useEffect(() => {
    const timer = setInterval(() => setToday(localDay(new Date())), REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  return today;
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
