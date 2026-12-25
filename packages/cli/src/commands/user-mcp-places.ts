import type { EditorMcpTarget } from './editors.ts';
import { type McpRemoveOutcome, removeOwnMcpEntry } from './mcp-config-removal.ts';

export function userMcpConfigPaths(target: EditorMcpTarget, home?: string): readonly string[] {
  try {
    const paths = new Set([target.configPath('', home), target.configPath('', home, {})]);
    const earlier = target.earlierConfigPath?.(home);
    if (earlier !== undefined) paths.add(earlier);
    return [...paths];
  } catch {
    return [];
  }
}

export function removeUserMcpEntry(
  target: EditorMcpTarget,
  home?: string,
  env?: NodeJS.ProcessEnv,
): McpRemoveOutcome {
  const outcomes = userMcpConfigPaths(target, home).map((path): McpRemoveOutcome => {
    const outcome = removeOwnMcpEntry(
      { ...target, configPath: () => path },
      '',
      home,
      undefined,
      env,
    );
    return outcome.kind === 'declined' ? { ...outcome, path } : outcome;
  });
  const [current = { kind: 'not-present' as const }, ...earlier] = outcomes;
  const refused = outcomes.find((outcome) => outcome.kind === 'declined');
  if (refused !== undefined) return refused;
  if (current.kind !== 'not-present') return current;
  return earlier.find((outcome) => outcome.kind === 'removed') ?? current;
}
