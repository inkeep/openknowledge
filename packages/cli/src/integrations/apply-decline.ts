import type { ApplyErrorId, EditorId } from '@inkeep/openknowledge-core';
import type { McpDeclineReason } from '../commands/mcp-config-write.ts';

export function applyErrorForDecline(
  editor: EditorId,
  reason: McpDeclineReason | undefined,
): ApplyErrorId {
  switch (reason) {
    case 'oversize':
      return 'file-too-large';
    case 'unparseable':
      return editor === 'openclaw' ? 'file-not-plain-json' : 'write-declined';
    case 'permission-denied':
    case 'missing-symlink-target':
    case 'unresolved-symlink':
    case 'not-a-file':
    case 'disappeared':
    case 'unreadable':
    case 'no-native-writer':
      return 'write-failed';
    default:
      return 'write-declined';
  }
}
