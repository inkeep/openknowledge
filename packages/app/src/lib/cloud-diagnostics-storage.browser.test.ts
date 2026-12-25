import { afterEach, describe, expect, test } from 'vitest';
import { installCloudDiagnosticsAccountReset } from './cloud-diagnostics-storage';
import { endAccountSession } from './data/end-account-session';

const RING = JSON.stringify([{ level: 'warn', at: Date.now(), message: 'notes/plan failed' }]);

function saveDiagnosticsRings(): void {
  sessionStorage.setItem('ok-cloud-console', RING);
  sessionStorage.setItem('ok-cloud-diagnostics', RING);
}

let uninstall: (() => void) | null = null;

afterEach(() => {
  uninstall?.();
  uninstall = null;
  sessionStorage.clear();
});

describe("a Cloud tab's diagnostics log", () => {
  test('survives a reload of the same account session and is gone for the next account, even what the page saved after the end', async () => {
    uninstall = installCloudDiagnosticsAccountReset();
    sessionStorage.setItem('ok-narrow-workspace-v1:p1', 'narrow');
    saveDiagnosticsRings();
    window.dispatchEvent(new Event('pagehide'));
    expect(sessionStorage.getItem('ok-cloud-console')).toBe(RING);
    expect(sessionStorage.getItem('ok-cloud-diagnostics')).toBe(RING);

    await endAccountSession();
    saveDiagnosticsRings();
    window.dispatchEvent(new Event('pagehide'));

    expect(sessionStorage.getItem('ok-cloud-console')).toBeNull();
    expect(sessionStorage.getItem('ok-cloud-diagnostics')).toBeNull();
    expect(sessionStorage.getItem('ok-narrow-workspace-v1:p1')).toBe('narrow');
  });
});
