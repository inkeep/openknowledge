import {
  CLOUD_DIAGNOSTICS_FORGET_EVENT,
  CLOUD_DIAGNOSTICS_STORAGE_NAMES,
} from '@inkeep/openknowledge-core/cloud-constants';
import { currentAccountSession } from './account-session';
import { sessionItem } from './browser-storage/web-storage';

function forgetCloudDiagnostics(): void {
  for (const name of CLOUD_DIAGNOSTICS_STORAGE_NAMES)
    sessionItem(name, {
      per: 'app',
      because: "the page's diagnostics client keeps these rings under its own unscoped names",
    }).remove();
}

export function installCloudDiagnosticsAccountReset(): () => void {
  const loadedSession = currentAccountSession();
  const forgetIfAccountEnded = () => {
    if (currentAccountSession() === loadedSession) return;
    window.dispatchEvent(new Event(CLOUD_DIAGNOSTICS_FORGET_EVENT));
    forgetCloudDiagnostics();
  };
  window.addEventListener('pagehide', forgetIfAccountEnded);
  return () => window.removeEventListener('pagehide', forgetIfAccountEnded);
}
