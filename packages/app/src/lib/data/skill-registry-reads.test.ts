import { OPENKNOWLEDGE_PLUGINS_REPO } from '@inkeep/openknowledge-core/constants/skills';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { queryClient } from './query-client';
import { discoveredSkillsReadOptions, popularSkillsReadOptions } from './skill-registry-reads';

const ACCOUNT = ['account'];

const SKILLS = {
  items: [{ name: 'notes', source: 'acme/skills', description: null, installs: 3 }],
  nextCursor: null,
};

let sent: URL[];

function replyWith(...replies: (() => Response)[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string) => {
      sent.push(new URL(String(url), 'http://local/'));
      const reply = replies[Math.min(sent.length, replies.length) - 1];
      if (reply === undefined) throw new Error('no reply');
      return reply();
    }),
  );
}

beforeEach(() => {
  sent = [];
  vi.stubGlobal('window', { location: new URL('http://local/') });
});

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe('the skills registry reads', () => {
  test('popular skills read the registry leaderboard with their limit, keeping what a newer server added', async () => {
    const newer = { ...SKILLS, items: [{ ...SKILLS.items[0], verified: true }], extra: true };
    replyWith(() => Response.json(newer));

    expect(await queryClient.query(popularSkillsReadOptions(ACCOUNT, 10))).toEqual(newer);
    expect(sent.map(({ pathname, search }) => `${pathname}${search}`)).toEqual([
      '/v1/skill-registry?limit=10',
    ]);
  });

  test('the discovered skills read the registry for their source', async () => {
    replyWith(() =>
      Response.json({
        items: [{ name: 'notes', source: 'acme/skills', description: null, installs: 3 }],
      }),
    );

    await queryClient.query(discoveredSkillsReadOptions(ACCOUNT));

    expect(sent.map(({ pathname, search }) => `${pathname}${search}`)).toEqual([
      `/v1/skill-registry/discover?source=${encodeURIComponent(OPENKNOWLEDGE_PLUGINS_REPO)}`,
    ]);
  });
});
