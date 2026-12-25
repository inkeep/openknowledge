import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import type { DerivedViewChannel } from '@/lib/cc1';
import { pageEvent } from './page-event';

export interface DocumentsChangedScope {
  readonly dirs?: readonly string[];
  readonly reconnect?: true;
}

interface DocumentsChange extends DocumentsChangedScope {
  readonly channels: DerivedViewChannel[];
}

const documentsChanged = pageEvent<DocumentsChange>('openknowledge:documents-changed');

export function emitDocumentsChanged(
  channels: DerivedViewChannel[] = ['files'],
  scope?: DocumentsChangedScope,
): void {
  documentsChanged.emit({ channels, ...scope });
}

export function subscribeToDocumentsChanged(
  onChange: (channels: DerivedViewChannel[], scope: DocumentsChangedScope) => void,
): () => void {
  return documentsChanged.subscribe(({ channels, ...scope }) => onChange(channels, scope));
}

export const { emit: emitDocPersisted, subscribe: subscribeToDocPersisted } = pageEvent<string>(
  'openknowledge:doc-persisted',
);

export const { emit: emitSkillsChanged, subscribe: subscribeToSkillsChanged } = pageEvent(
  'openknowledge:skills-changed',
);

let movingSkills: ReadonlySet<string> = new Set();
const movingSkillKey = (scope: SkillScope, name: string) => `${scope}\u0000${name}`;

export function beginOptimisticSkillMove(fromScope: SkillScope, name: string): void {
  movingSkills = new Set(movingSkills).add(movingSkillKey(fromScope, name));
  emitSkillsChanged();
}

export function endOptimisticSkillMove(fromScope: SkillScope, name: string): void {
  const ended = movingSkillKey(fromScope, name);
  if (!movingSkills.has(ended)) return;
  movingSkills = new Set([...movingSkills].filter((key) => key !== ended));
  emitSkillsChanged();
}

const pendingSkillWrites = new Map<string, number>();
const pendingSkillRelocations = new Map<string, number>();

registerBrainScopeReset(() => {
  movingSkills = new Set();
  pendingSkillRelocations.clear();
});

function holdSkill(holds: Map<string, number>, key: string): void {
  holds.set(key, (holds.get(key) ?? 0) + 1);
}

function releaseSkill(holds: Map<string, number>, key: string): boolean {
  const count = holds.get(key);
  if (count === undefined) return false;
  if (count <= 1) holds.delete(key);
  else holds.set(key, count - 1);
  return true;
}

export function beginSkillWrite(scope: SkillScope, name: string): void {
  holdSkill(pendingSkillWrites, movingSkillKey(scope, name));
  emitSkillsChanged();
}

export function endSkillWrite(scope: SkillScope, name: string): void {
  if (releaseSkill(pendingSkillWrites, movingSkillKey(scope, name))) emitSkillsChanged();
}

export function isSkillWritePending(scope: SkillScope, name: string): boolean {
  return pendingSkillWrites.has(movingSkillKey(scope, name));
}

export function beginSkillRelocation(scope: SkillScope, name: string): void {
  holdSkill(pendingSkillRelocations, movingSkillKey(scope, name));
  beginSkillWrite(scope, name);
}

export function endSkillRelocation(scope: SkillScope, name: string): void {
  releaseSkill(pendingSkillRelocations, movingSkillKey(scope, name));
  endSkillWrite(scope, name);
}

export function isSkillRelocating(scope: SkillScope, name: string): boolean {
  return pendingSkillRelocations.has(movingSkillKey(scope, name));
}

export function pendingSkillWritesKey(): string {
  return [...pendingSkillWrites.keys()].sort().join('\u0001');
}

export function isOptimisticallyMoving(scope: SkillScope, name: string): boolean {
  return movingSkills.has(movingSkillKey(scope, name));
}

export function optimisticSkillMoves(): ReadonlySet<string> {
  return movingSkills;
}

export function applyOptimisticSkillMoves<T extends { scope: SkillScope; name: string }>(
  skills: readonly T[],
  moving: ReadonlySet<string>,
): readonly T[] {
  if (moving.size === 0) return skills;
  return skills.filter((s) => !moving.has(movingSkillKey(s.scope, s.name)));
}
