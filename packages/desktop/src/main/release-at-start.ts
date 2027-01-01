import { exportOwnReleaseVersion } from '@inkeep/openknowledge-core/brain-discovery';

export function exportOwnReleaseAtStart(): void {
  exportOwnReleaseVersion(process.env, undefined, process.resourcesPath);
}
