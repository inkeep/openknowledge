import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { toast } from '@/lib/toast';

export async function deleteBugReport(
  bugReport: OkDesktopBridge['bugReport'],
  id: string,
  notDeleted: () => string,
): Promise<void> {
  const deleted = await bugReport.delete(id).catch((error: unknown) => {
    console.warn('[bug-report] delete failed:', error);
    return { ok: false, reason: 'io-error' } as const;
  });
  if (!deleted.ok && deleted.reason !== 'not-found') {
    toast.show({ title: notDeleted(), tone: 'error' });
  }
}
