import { resolveBrain } from '../shared/brain.ts';
import type { FederatedBrains } from './types.ts';

export async function resolveFederated(
  brains: FederatedBrains,
  selector: string | undefined,
  options?: {
    readonly exactIdMissing?: true;
    readonly purpose?: 'delete';
    readonly fresh?: boolean;
    readonly allowRemembered?: boolean;
  },
) {
  const invalid = selector === undefined ? undefined : brains.selectorError?.(selector);
  if (invalid) return { ok: false as const, error: invalid };
  const exact =
    selector !== undefined && !options?.exactIdMissing
      ? await brains.findById?.(selector, { allowRemembered: options?.allowRemembered })
      : undefined;
  if (exact !== undefined && exact !== 'list') return exact;
  const early = await brains.resolve?.(selector, options?.purpose);
  if (early) return early;
  if (selector === undefined && brains.defaultProject) return brains.defaultProject();
  const requireFresh = options?.fresh ?? false;
  const direct = selector?.includes('/')
    ? await brains.qualified?.(selector, { fresh: requireFresh })
    : undefined;
  if (direct !== undefined && direct !== 'list') return direct;
  const current = selector === undefined ? await brains.current?.() : undefined;
  const fallback =
    options?.exactIdMissing || exact === 'list' || direct === 'list' ? 'after-lookup' : undefined;
  const missingId = options?.exactIdMissing || brains.findById !== undefined ? selector : undefined;
  const listed = async (fresh: boolean) => {
    const page = await brains.page?.(fresh);
    const reachable = page?.projects ?? (await brains.list({ fresh, fallback }));
    const candidates =
      missingId === undefined
        ? reachable
        : reachable.filter((brain) => brain.id !== missingId && brain.projectId !== missingId);
    if (
      page?.nextCursor &&
      selector !== undefined &&
      !selector.includes('/') &&
      !candidates.some((brain) => brain.id === selector || brain.projectId === selector)
    )
      return {
        ok: false as const,
        error: {
          code: 'ambiguous-brain' as const,
          message: 'The brain list is incomplete. Pass a brain ID or workspace/brain.',
          retryable: false,
        },
      };
    return resolveBrain(selector, candidates, current);
  };
  if (!requireFresh) {
    const cached = await listed(false);
    if (cached.ok || selector === undefined || cached.error.code !== 'unknown-brain') return cached;
  }
  const fresh = await listed(true);
  if (fresh.ok || selector === undefined || fresh.error.code !== 'unknown-brain') return fresh;
  const former = await brains.formerAlias?.(selector);
  if (former) return { ok: true as const, project: former };
  if (!brains.unknownProjectHint) return fresh;
  return {
    ...fresh,
    error: { ...fresh.error, message: `${fresh.error.message} ${brains.unknownProjectHint}` },
  };
}
