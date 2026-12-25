interface NamedWorkspace {
  readonly name: string;
  readonly alias: string;
}

export function workspaceNameAmong(
  listed: readonly NamedWorkspace[],
  workspace: NamedWorkspace,
): string {
  return listed.some((other) => other.alias !== workspace.alias && other.name === workspace.name)
    ? `${workspace.name} (${workspace.alias})`
    : workspace.name;
}
