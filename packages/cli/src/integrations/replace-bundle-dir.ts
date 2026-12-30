import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { renameSyncWithRetries } from '@inkeep/openknowledge-core/util/atomic-yaml-write';

export function replaceBundleDir(
  sourceDir: string,
  skillPath: string,
  renderSkillMd: (text: string) => string = (text) => text,
): 'written' | 'overwritten' {
  const targetDir = dirname(skillPath);
  const action = existsSync(skillPath) ? 'overwritten' : 'written';
  if (action === 'written' && existsSync(targetDir)) {
    throw new Error(
      `Refusing to replace ${targetDir}: it exists but holds no SKILL.md, so it is not a bundle OpenKnowledge wrote. Move it aside and try again.`,
    );
  }
  const parent = dirname(targetDir);
  mkdirSync(parent, { recursive: true });
  const tempDir = mkdtempSync(join(parent, '.openknowledge-'));
  const staged = join(tempDir, 'new');
  const backup = join(tempDir, 'previous');
  let movedAside = false;
  try {
    copyBundleContents(sourceDir, staged);
    const skillMd = join(staged, basename(skillPath));
    writeFileSync(
      skillMd,
      renderSkillMd(readFileSync(join(sourceDir, basename(skillPath)), 'utf8')),
    );
    if (action === 'overwritten') {
      renameSyncWithRetries(targetDir, backup);
      movedAside = true;
    }
    renameSyncWithRetries(staged, targetDir);
  } catch (error) {
    if (movedAside) renameSyncWithRetries(backup, targetDir);
    removeTempDir(tempDir);
    throw error;
  }
  removeTempDir(tempDir);
  return action;
}

function removeTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}

function copyBundleContents(sourceDir: string, targetDir: string): void {
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.name === '_changelog.md') continue;
    const source = join(sourceDir, entry.name);
    const target = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copyBundleContents(source, target);
    } else {
      copyFileSync(source, target);
    }
  }
}
