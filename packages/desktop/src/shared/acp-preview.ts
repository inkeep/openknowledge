import type { DesktopBuild } from '@inkeep/openknowledge-core/desktop-build';

export function supportsAcpPreview(build: Pick<DesktopBuild, 'purpose' | 'rawVariant'>): boolean {
  return build.purpose !== 'distribution' || build.rawVariant === 'beta';
}

export function acpPreviewOptions(available: boolean, flag: string | undefined) {
  return { acpPreviewAvailable: available, acpPreviewDefault: available && flag === '1' };
}
