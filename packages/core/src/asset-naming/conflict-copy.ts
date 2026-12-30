const CONFLICT_ACTOR = /^[A-Za-z0-9-]+$/;
const CONFLICT_COPY_MARKS = /(?:\.sync-conflict-\d{8}-\d{6}-[a-z0-9-]+)+$/i;

export function conflictCopyPrefix(relPath: string): string {
  return `${relPath}.sync-conflict-`;
}

export function conflictCopyName(relPath: string, at: Date, actor: string): string {
  if (!CONFLICT_ACTOR.test(actor)) {
    throw new RangeError('conflict copy actor must match [A-Za-z0-9-]+');
  }
  const stamp = at
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, '')
    .replace('T', '-');
  return `${conflictCopyPrefix(relPath)}${stamp}-${actor}`;
}

export function withoutConflictCopyMarks(name: string): string {
  return name.replace(CONFLICT_COPY_MARKS, '');
}
