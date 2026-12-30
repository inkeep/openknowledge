export function watcherReportsSavedFolders(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin';
}
