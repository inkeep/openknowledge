import { describe, expect, test } from 'vitest';
import { isTargetOfferedOnHost } from './targets.ts';

describe('isTargetOfferedOnHost', () => {
  const macAndWindowsOnly = { platforms: ['darwin', 'win32'] as const };

  test.each([
    ['withholds an app this computer has no build of', 'linux', false, false],
    ['offers it all the same once it is found there', 'linux', true, true],
    ['offers it on a computer it has a build for', 'darwin', false, true],
    ['offers it when the computer is not known', undefined, false, true],
  ] as const)('%s', (_, platform, installed, offered) => {
    expect(isTargetOfferedOnHost(macAndWindowsOnly, { platform, installed })).toBe(offered);
  });
});
