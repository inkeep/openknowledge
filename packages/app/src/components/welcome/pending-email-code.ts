import { sessionItem } from '@/lib/browser-storage/web-storage';
import { type PendingEmailCode, PendingEmailCodeSchema } from './email-code-state';

const pendingEmailCodeItem = sessionItem('ok-pending-email-code-v1', {
  per: 'app',
  because: 'the sign-in page has no account yet, and the code is kept for this tab only',
});

export function readPendingEmailCode(): PendingEmailCode | null {
  const raw = pendingEmailCodeItem.read();
  if (raw === null) return null;
  try {
    return PendingEmailCodeSchema.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}

export function rememberPendingEmailCode(pending: PendingEmailCode): void {
  pendingEmailCodeItem.write(JSON.stringify(pending));
}

export function forgetPendingEmailCode(): void {
  pendingEmailCodeItem.remove();
}
