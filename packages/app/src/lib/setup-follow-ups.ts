import * as z from 'zod';
import { sessionItem } from './browser-storage/web-storage';
import { accountStorageScope } from './storage-scope';

const FollowUpStateSchema = z.enum(['pending', 'failed']);
const NewsletterStateSchema = z.enum(['pending', 'signed-up', 'failed']);

const SetupFollowUpsSchema = z.strictObject({
  workspaceId: z.string(),
  membershipApplied: z.boolean(),
  companyAccess: z.strictObject({ domain: z.string(), state: FollowUpStateSchema }).nullable(),
  newsletter: z.strictObject({ email: z.string(), state: NewsletterStateSchema }).nullable(),
});

export type SetupFollowUps = z.infer<typeof SetupFollowUpsSchema>;

const StoredSetupFollowUpsSchema = z
  .string()
  .transform((raw, context) => {
    try {
      return JSON.parse(raw);
    } catch {
      context.addIssue({ code: 'custom', message: 'Not JSON' });
      return z.NEVER;
    }
  })
  .pipe(z.array(SetupFollowUpsSchema));

function stored(accountId: string) {
  return sessionItem('setup-follow-ups-v2', accountStorageScope(accountId));
}

export function readSetupFollowUps(accountId: string): readonly SetupFollowUps[] {
  const raw = stored(accountId)?.read() ?? null;
  if (raw === null) return [];
  return StoredSetupFollowUpsSchema.safeParse(raw).data ?? [];
}

export function writeSetupFollowUps(accountId: string, followUps: SetupFollowUps): boolean {
  const others = readSetupFollowUps(accountId).filter(
    (entry) => entry.workspaceId !== followUps.workspaceId,
  );
  const kept =
    followUps.companyAccess === null && followUps.newsletter === null
      ? others
      : [...others, followUps];
  const item = stored(accountId);
  if (item === undefined) return false;
  return kept.length === 0 ? item.remove() : item.write(JSON.stringify(kept));
}

// precedent #project-scope-as-one-unit app-wide: the workspaces whose setup page is unloading, so their unfinished steps are left to the next page.
const setupPagesLeft = new Set<string>();

// precedent #project-scope-as-one-unit app-wide: the workspaces whose setup invite step is on screen, keyed by workspace and released when that step unmounts.
const companyAccessOnScreen = new Set<string>();

export function showCompanyAccessOnScreen(workspaceId: string): void {
  setupPagesLeft.delete(workspaceId);
  companyAccessOnScreen.add(workspaceId);
}

export function hideCompanyAccessOnScreen(workspaceId: string): void {
  companyAccessOnScreen.delete(workspaceId);
}

export function companyAccessIsOnScreen(workspaceId: string): boolean {
  return companyAccessOnScreen.has(workspaceId);
}

export function leaveSetupPage(workspaceId: string): void {
  companyAccessOnScreen.delete(workspaceId);
  setupPagesLeft.add(workspaceId);
}

export function setupPageLeft(workspaceId: string): boolean {
  return setupPagesLeft.has(workspaceId);
}
