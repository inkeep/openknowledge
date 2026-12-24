import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';

const electron: string = createRequire(import.meta.url)('electron');

const REPLACE_BUNDLE_DIR = new URL(
  '../../../cli/src/integrations/replace-bundle-dir.ts',
  import.meta.url,
).href;

function archiveHolding(skill: Buffer, asset: Buffer): Buffer {
  const listing = Buffer.from(
    JSON.stringify({
      files: {
        project: {
          files: {
            'SKILL.md': { size: skill.length, offset: '0' },
            references: {
              files: { 'asset.bin': { size: asset.length, offset: String(skill.length) } },
            },
          },
        },
      },
    }),
  );
  const listingSize = Math.ceil((listing.length + 4) / 4) * 4;
  const header = Buffer.alloc(12 + listingSize);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(listingSize + 4, 4);
  header.writeUInt32LE(listingSize, 8);
  header.writeUInt32LE(listing.length, 12);
  listing.copy(header, 16);
  return Buffer.concat([header, skill, asset]);
}

test('Electron installs a skill folder out of the app archive, and replaces an older copy whole', () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-skill-asar-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const skill = Buffer.from('---\nname: openknowledge\n---\nBundled skill\n');
  const asset = Buffer.from([0, 255, 13, 10, 128]);
  writeFileSync(join(root, 'app.asar'), archiveHolding(skill, asset));
  const installed = join(root, '.pi', 'skills', 'openknowledge');
  const { NODE_OPTIONS: _ownOptions, ...env } = process.env;

  const answers = execFileSync(
    electron,
    [
      '--input-type=module',
      '--eval',
      `import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { replaceBundleDir } from ${JSON.stringify(REPLACE_BUNDLE_DIR)};
      const [archived, installed] = process.argv.slice(1);
      const install = () => replaceBundleDir(archived, join(installed, 'SKILL.md'));
      const first = install();
      writeFileSync(join(installed, 'stale.txt'), 'old');
      process.stdout.write(first + ' ' + install());`,
      join(root, 'app.asar', 'project'),
      installed,
    ],
    { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 20_000 },
  );

  expect(answers).toBe('written overwritten');
  expect(readdirSync(installed, { recursive: true }).map(String).sort()).toEqual([
    'SKILL.md',
    'references',
    join('references', 'asset.bin'),
  ]);
  expect(readFileSync(join(installed, 'SKILL.md'))).toEqual(skill);
  expect(readFileSync(join(installed, 'references', 'asset.bin'))).toEqual(asset);
});
