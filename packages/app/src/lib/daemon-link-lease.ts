import type { CloudAssetLinkLease } from '@inkeep/openknowledge-core/desktop-bridge';

function sendLease(lease: CloudAssetLinkLease): void {
  void window.okDesktop?.cloud.leaseAssetLink(lease).then(
    (result) => {
      if (!result.ok) {
        console.warn('[daemon-link-lease] the Desktop app refused a link lease', {
          action: lease.action,
          reason: result.reason,
        });
      }
    },
    (error: unknown) => {
      console.warn('[daemon-link-lease] a link lease did not reach the Desktop app', {
        action: lease.action,
        error,
      });
    },
  );
}

export function holdDaemonLinkLease(
  brainUrl: string,
  relPath: string,
  parentPath: string,
): () => void {
  sendLease({ projectUrl: brainUrl, action: 'take', relPath, parentPath });
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    sendLease({ projectUrl: brainUrl, action: 'release', relPath, parentPath });
  };
}
