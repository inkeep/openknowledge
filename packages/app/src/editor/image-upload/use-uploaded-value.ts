import { useEffect, useRef } from 'react';
import type { CommitOutcome } from '@/components/PropertyWidgets';
import type { UploadPathFollow } from './upload-file.ts';

export type UploadedCommit =
  | ((url: string, isMove: boolean) => void)
  | ((url: string, isMove: boolean) => CommitOutcome);

export interface UploadedValue {
  follow(): UploadPathFollow;
  set(url: string): void;
}

export function useUploadedValue(value: string | undefined, commit: UploadedCommit): UploadedValue {
  const own = useRef<string | null>(null);
  const latestCommit = useRef(commit);
  const lifetime = useRef<AbortController | null>(null);

  useEffect(() => {
    latestCommit.current = commit;
  });

  useEffect(() => {
    if (value !== own.current) own.current = null;
  }, [value]);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  const save = (url: string, isMove: boolean): void => {
    own.current = url;
    if (latestCommit.current(url, isMove) === 'refused') own.current = null;
  };
  return {
    follow: () => ({
      signal: lifetime.current?.signal ?? AbortSignal.abort(),
      onMoved: (fromUrl, toUrl) => {
        if (own.current === fromUrl) save(toUrl, true);
      },
    }),
    set: (url) => save(url, false),
  };
}
