import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  __resetServerVersionStoreForTests,
  observeServerVersion,
  type ServerVersion,
  type ServerVersionChange,
  subscribeServerVersionChange,
} from './server-version-store';

const LOADED = { runtimeVersion: '0.83.1', protocolVersion: 2 };
const OLDER = { runtimeVersion: '0.82.4', protocolVersion: 2 };
const NEWER = { runtimeVersion: '0.83.2', protocolVersion: 2 };
const NEWEST = { runtimeVersion: '0.84.0', protocolVersion: 2 };
const OTHER_PROTOCOL = { runtimeVersion: '0.83.1', protocolVersion: 3 };
const UNREPORTED = { runtimeVersion: null, protocolVersion: null };

beforeEach(__resetServerVersionStoreForTests);
afterEach(__resetServerVersionStoreForTests);

function changesSeenWhile(versions: readonly ServerVersion[]): ServerVersionChange[] {
  const changes: ServerVersionChange[] = [];
  subscribeServerVersionChange((change) => changes.push(change));
  for (const version of versions) observeServerVersion({ ...version });
  return changes;
}

test.each([
  { server: 'restarts on the version the tab loaded from', later: [LOADED], told: [] },
  { server: 'moves to a newer runtime version', later: [NEWER], told: [[NEWER, true]] },
  { server: 'moves to an older runtime version', later: [OLDER], told: [[OLDER, true]] },
  {
    server: 'moves to another protocol on the same runtime version',
    later: [OTHER_PROTOCOL],
    told: [[OTHER_PROTOCOL, true]],
  },
  { server: 'stops reporting its version', later: [UNREPORTED], told: [[UNREPORTED, true]] },
  {
    server: 'is read several times on its new version',
    later: [NEWER, NEWER, NEWER],
    told: [[NEWER, true]],
  },
  {
    server: 'moves twice',
    later: [NEWER, NEWEST],
    told: [
      [NEWER, true],
      [NEWEST, true],
    ],
  },
  {
    server: 'goes back to the version the tab loaded from',
    later: [NEWER, LOADED],
    told: [
      [NEWER, true],
      [LOADED, false],
    ],
  },
] satisfies ReadonlyArray<{
  server: string;
  later: ServerVersion[];
  told: Array<[ServerVersion, boolean]>;
}>)('a tab hears once of each change when its server $server', ({ later, told }) => {
  expect(changesSeenWhile([LOADED, ...later])).toEqual(
    told.map(([current, drifted]) => ({ loaded: LOADED, current, drifted })),
  );
});

test('a server that never reports its version never drifts', () => {
  expect(changesSeenWhile([UNREPORTED, UNREPORTED])).toEqual([]);
});
