import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { type QueryKey, useQueryClient } from '@tanstack/react-query';
import { queryFailureAt } from '@/lib/data/query-client';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { isSelfManagedDesktop, unreadableAnswerGuidance } from '@/lib/public-api-guidance';

export interface AppUpdateGuidance {
  readonly message: string;
  readonly updateBridge: OkDesktopBridge | null;
}

export function workspaceListGuidance(error: unknown): AppUpdateGuidance | undefined {
  const bridge = window.okDesktop;
  if (bridge === undefined || classifyPublicApiError(error).source !== 'response') return undefined;
  return {
    message: unreadableAnswerGuidance(),
    updateBridge: isSelfManagedDesktop() ? null : bridge,
  };
}

export function useWorkspaceListGuidance(
  queryKey: QueryKey,
  read: { readonly error: unknown; readonly errorUpdatedAt: number },
): AppUpdateGuidance | undefined {
  const client = useQueryClient();
  return workspaceListGuidance(read.error ?? queryFailureAt(client, queryKey, read.errorUpdatedAt));
}
