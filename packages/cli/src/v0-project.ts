import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { OPEN_KNOWLEDGE_DOCS_URL } from '@inkeep/openknowledge-core/constants/menu-labels';
import { RETIRED_CONFIG_DIR } from '@inkeep/openknowledge-core/constants/openknowledge-dir';

export const MIGRATION_GUIDE_URL = `${OPEN_KNOWLEDGE_DOCS_URL}/migrate/v0-to-v1`;

export function isInV0Project(folder: string, homes: ReadonlySet<string>): boolean {
  for (let root = folder; ; root = dirname(root)) {
    if (
      !homes.has(root) &&
      statSync(join(root, RETIRED_CONFIG_DIR), { throwIfNoEntry: false })?.isDirectory()
    )
      return true;
    if (dirname(root) === root) return false;
  }
}

export function v0ProjectNotice(folder: string): string | undefined {
  try {
    if (isInV0Project(realpathSync.native(folder), new Set([realpathSync.native(homedir())])))
      return `OpenKnowledge v0 project found. v0 settings, comments and ignore files don't carry over. See ${MIGRATION_GUIDE_URL}`;
  } catch {
    return undefined;
  }
}
