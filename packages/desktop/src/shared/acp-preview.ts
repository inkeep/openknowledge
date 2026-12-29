import type { DesktopBuild } from '@inkeep/openknowledge-core/desktop-build';

export type AcpPreviewPolicy = 'enabled' | 'opt-in' | 'disabled';

export function acpPreviewPolicy(
  build: Pick<DesktopBuild, 'purpose' | 'rawVariant'>,
): AcpPreviewPolicy {
  if (build.purpose === 'distribution') return build.rawVariant === 'beta' ? 'opt-in' : 'disabled';
  return build.purpose === 'isolated-qa' ? 'enabled' : 'opt-in';
}

export function offersAcpPreview(policy: AcpPreviewPolicy, flag: string | undefined): boolean {
  return policy === 'enabled' || (policy === 'opt-in' && flag === '1');
}
