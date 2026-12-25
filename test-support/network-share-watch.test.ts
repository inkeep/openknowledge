import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { NetworkShareWatch } from './network-share-watch.test-helper.ts';

let root = '';

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'ok-share-watch-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test.skipIf(process.platform === 'win32')(
  'only an access that follows a chain of links to the share is reported',
  () => {
    const watch = new NetworkShareWatch();
    const files = watch.files(fs);
    const at = (...names: string[]) => join(root, ...names);
    fs.mkdirSync(at('folder'));
    fs.symlinkSync('//server.invalid/share', at('last'));
    fs.symlinkSync('../last', at('folder', 'middle'));
    fs.symlinkSync('folder/middle', at('first'));

    files.lstatSync(at('first'));
    files.readlinkSync(at('folder', 'middle'));
    files.existsSync(at('folder'));
    expect(watch.paths).toHaveLength(3);
    expect(watch.reachedShare).toEqual([]);

    files.existsSync(at('first'));
    files.lstatSync(at('first', 'info'), { throwIfNoEntry: false });
    files.existsSync('//server.invalid/share');
    expect(watch.reachedShare).toEqual([
      at('first'),
      at('first', 'info'),
      '//server.invalid/share',
    ]);
  },
);
