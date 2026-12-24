import { createHash } from 'node:crypto';

export function byRelPath(a: { readonly relPath: string }, b: { readonly relPath: string }) {
  return a.relPath.localeCompare(b.relPath);
}

export function startSkillBundleHash(skillMd: string) {
  const hash = createHash('sha256');
  hash.update(`SKILL.md\n${skillMd}\n`);
  return {
    add(relPath: string, content: string | Uint8Array): void {
      hash.update(`${relPath}\n`);
      hash.update(content);
      hash.update('\n');
    },
    digest: (): string => hash.digest('hex'),
  };
}

export function skillBundleContentHash(
  skillMd: string,
  files: readonly {
    readonly relPath: string;
    readonly content: string | null;
    readonly bytes?: Uint8Array;
  }[],
): string {
  const hash = startSkillBundleHash(skillMd);
  for (const f of [...files].sort(byRelPath)) hash.add(f.relPath, f.bytes ?? f.content ?? '');
  return hash.digest();
}
