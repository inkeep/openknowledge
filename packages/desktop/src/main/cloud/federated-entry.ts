import {
  classifyExistingMcpEntry,
  entryLaunchesOk,
  isEntryUpToDate,
  isGuideEntry,
  userMcpTarget,
} from '@inkeep/openknowledge';
import {
  ALL_EDITOR_IDS,
  classifyMcpLauncherEntry,
  type EditorId,
  RETIRED_MCP_LAUNCHER_FAMILIES,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core';

function userEntry(id: EditorId, home: string) {
  const target = userMcpTarget(id);
  if (target.scope !== 'global') return undefined;
  const existing = classifyExistingMcpEntry(target, '', home);
  return existing.kind === 'present' ? existing.entry : undefined;
}

export function aiToolStartsOpenKnowledge(home: string): boolean {
  return ALL_EDITOR_IDS.some((id) => {
    const entry = userEntry(id, home);
    return isEntryUpToDate(entry) || entryLaunchesOk(entry);
  });
}

export function federatedEntryInstalled(home: string): boolean {
  return ALL_EDITOR_IDS.some((id) => {
    const entry = userEntry(id, home);
    if (entry === undefined) return false;
    if (isEntryUpToDate(entry) || isGuideEntry(id, entry)) return true;
    if (resolveDesktopProductName() === 'oss') return false;
    const launcher = classifyMcpLauncherEntry(entry);
    return (
      launcher.kind === 'recognized' &&
      !RETIRED_MCP_LAUNCHER_FAMILIES.has(launcher.descriptor.family)
    );
  });
}
