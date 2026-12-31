import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { migrateLegacyUserDataDir } from './userdata-migration.ts';

function ourStateJson(markerPath: string): string {
  return JSON.stringify({
    recentProjects: [
      { path: markerPath, name: 'Marker', lastOpenedAt: '2026-01-01T00:00:00.000Z' },
    ],
    lastOpenedProject: markerPath,
    projectSessions: {},
    schemaVersion: 1,
  });
}

const NOOP_LOGGER = { event: () => {} };

function filesIn(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
  );
}

describe('migrateLegacyUserDataDir', () => {
  let appSupport: string;
  let targetDir: string;
  let legacyDir: string;

  beforeEach(() => {
    appSupport = mkdtempSync(join(tmpdir(), 'ok-userdata-migrate-'));
    targetDir = join(appSupport, 'OpenKnowledge');
    legacyDir = join(appSupport, 'Open Knowledge');
  });

  afterEach(() => {
    rmSync(appSupport, { recursive: true, force: true });
  });

  function seedLegacy(stateJson: string | null, extra?: Record<string, string>): void {
    mkdirSync(legacyDir, { recursive: true });
    if (stateJson !== null) writeFileSync(join(legacyDir, 'state.json'), stateJson);
    for (const [name, contents] of Object.entries(extra ?? {})) {
      writeFileSync(join(legacyDir, name), contents);
    }
  }

  test('skips on non-darwin platforms (no fs changes)', async () => {
    seedLegacy(ourStateJson('/p'));
    const result = await migrateLegacyUserDataDir({
      userDataDir: targetDir,
      platform: 'win32',
      logger: NOOP_LOGGER,
    });
    expect(result.status).toBe('skipped-non-darwin');
    expect(existsSync(legacyDir)).toBe(true);
    expect(existsSync(targetDir)).toBe(false);
  });

  test('is dormant until the userData basename is the new name', async () => {
    seedLegacy(ourStateJson('/p'));
    const result = await migrateLegacyUserDataDir({
      userDataDir: legacyDir,
      platform: 'darwin',
      logger: NOOP_LOGGER,
    });
    expect(result.status).toBe('skipped-not-target-name');
    expect(existsSync(join(legacyDir, 'state.json'))).toBe(true);
  });

  test('skips when the target is already initialized (state.json present)', async () => {
    seedLegacy(ourStateJson('/legacy'));
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, 'state.json'), ourStateJson('/already-here'));
    const result = await migrateLegacyUserDataDir({
      userDataDir: targetDir,
      platform: 'darwin',
      logger: NOOP_LOGGER,
    });
    expect(result.status).toBe('skipped-already-initialized');
    expect(existsSync(join(legacyDir, 'state.json'))).toBe(true);
    expect(readFileSync(join(targetDir, 'state.json'), 'utf8')).toBe(ourStateJson('/already-here'));
  });

  test('skips when there is no legacy dir (fresh post-rename install)', async () => {
    const result = await migrateLegacyUserDataDir({
      userDataDir: targetDir,
      platform: 'darwin',
      logger: NOOP_LOGGER,
    });
    expect(result.status).toBe('skipped-no-legacy-dir');
  });

  test('does NOT adopt a foreign dir whose state.json is not our shape', async () => {
    const foreign = JSON.stringify({ theirApp: true, windows: [1, 2, 3] });
    seedLegacy(foreign);
    const result = await migrateLegacyUserDataDir({
      userDataDir: targetDir,
      platform: 'darwin',
      logger: NOOP_LOGGER,
    });
    expect(result.status).toBe('skipped-unrecognized-legacy');
    expect(existsSync(join(legacyDir, 'state.json'))).toBe(true);
    expect(readFileSync(join(legacyDir, 'state.json'), 'utf8')).toBe(foreign);
    expect(existsSync(join(targetDir, 'state.json'))).toBe(false);
  });

  test('does NOT adopt a legacy dir with no state.json (cannot verify ownership)', async () => {
    seedLegacy(null, { 'some-cache': 'x' });
    const result = await migrateLegacyUserDataDir({
      userDataDir: targetDir,
      platform: 'darwin',
      logger: NOOP_LOGGER,
    });
    expect(result.status).toBe('skipped-unrecognized-legacy');
    expect(existsSync(legacyDir)).toBe(true);
  });

  test('copies our saved state and changes nothing else in either folder', async () => {
    const state = ourStateJson('/my/project');
    seedLegacy(state, { Preferences: 'legacy', 'window-state.json': '{"bounds":1}' });
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, 'Preferences'), 'current');
    const legacyBefore = filesIn(legacyDir);

    const result = await migrateLegacyUserDataDir({
      userDataDir: targetDir,
      platform: 'darwin',
      logger: NOOP_LOGGER,
    });

    expect(result.status).toBe('migrated');
    expect(filesIn(targetDir)).toEqual({ Preferences: 'current', 'state.json': state });
    expect(filesIn(legacyDir)).toEqual(legacyBefore);
  });

  test("reports 'failed' when the target can't be written, and the next launch can finish", async () => {
    const state = ourStateJson('/p');
    seedLegacy(state);
    writeFileSync(targetDir, 'not a directory');
    const migrate = () =>
      migrateLegacyUserDataDir({
        userDataDir: targetDir,
        platform: 'darwin',
        logger: NOOP_LOGGER,
      });

    expect((await migrate()).status).toBe('failed');
    expect(filesIn(legacyDir)).toEqual({ 'state.json': state });

    rmSync(targetDir);
    expect((await migrate()).status).toBe('migrated');
    expect(filesIn(targetDir)).toEqual({ 'state.json': state });
  });

  test('is idempotent — a second run is a no-op skip', async () => {
    seedLegacy(ourStateJson('/p'));
    const first = await migrateLegacyUserDataDir({
      userDataDir: targetDir,
      platform: 'darwin',
      logger: NOOP_LOGGER,
    });
    expect(first.status).toBe('migrated');
    const second = await migrateLegacyUserDataDir({
      userDataDir: targetDir,
      platform: 'darwin',
      logger: NOOP_LOGGER,
    });
    expect(second.status).toBe('skipped-already-initialized');
  });
});
