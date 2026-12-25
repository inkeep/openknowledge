import { describe, expect, it } from 'vitest';
import { launcherAfterSignOut, signOutSucceeded } from './launcher-url';

const origin = 'https://cloud.example';

describe('launcher URLs', () => {
  it('lands a sign-out on the bare address, with no query', () => {
    expect(launcherAfterSignOut(origin)).toBe('https://cloud.example/');
  });

  it.each<[string, () => Response | null, boolean]>([
    ['a confirmed sign-out', () => Response.json({ success: true }), true],
    ['a session that had ended already', () => new Response(null, { status: 401 }), true],
    ['an answer that confirms nothing', () => Response.json({ projects: 2 }), false],
    ['an answer that is not JSON', () => new Response('ok'), false],
    ['a refusal', () => Response.json({ success: true }, { status: 503 }), false],
    ['no answer', () => null, false],
  ])('reads %s', async (_name, answer, signedOut) => {
    expect(await signOutSucceeded(answer())).toBe(signedOut);
  });
});
