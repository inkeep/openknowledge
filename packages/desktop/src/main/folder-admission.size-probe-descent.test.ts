import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverBrain } from '@inkeep/openknowledge-server';
import { expect, test } from 'vitest';

test.for(['linked', 'real'])(
  'a folder reached through a %s directory opens its enclosing brain',
  async (placement, { onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), 'ok-enclosing-brain-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const homeDir = realpathSync(root);
    const projectDir = join(homeDir, 'brain');
    const pickedPath = join(projectDir, 'notes', 'picked');
    mkdirSync(pickedPath, { recursive: true });
    mkdirSync(join(projectDir, '.openknowledge'));
    writeFileSync(join(projectDir, '.openknowledge', 'config.yml'), '$schema: x\n');
    const notes = join(projectDir, 'notes');
    const entry = placement === 'linked' ? join(homeDir, 'link') : notes;
    if (placement === 'linked') {
      symlinkSync(notes, entry, process.platform === 'win32' ? 'junction' : 'dir');
    }

    expect(await discoverBrain(join(entry, 'picked'), { homeDir })).toEqual({
      kind: 'managed',
      projectDir,
      pickedPath,
      ancestorPromoted: true,
    });
  },
);
