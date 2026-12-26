const COLLISION_SAMPLE_SIZE = 20;

export interface FoldCollision {
  readonly kind: 'doc' | 'folder';
  readonly parentFolderId: string | null;
  readonly ids: readonly string[];
}

export function summarizeFoldCollisions(collisions: readonly FoldCollision[]) {
  const ids = collisions.flatMap((collision) => collision.ids);
  return {
    groups: collisions.length,
    records: ids.length,
    sampleIds: ids.slice(0, COLLISION_SAMPLE_SIZE),
  };
}
