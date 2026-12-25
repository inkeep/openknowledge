import { afterEach, describe, expect, test, vi } from 'vitest';
import { okCliCommandName } from './channel-cli-copy';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('channel CLI copy', () => {
  test('names Stable without a desktop bridge', () => {
    expect(okCliCommandName()).toBe('openknowledge');
  });

  test('names Beta when main hands the window the Beta command', () => {
    vi.stubGlobal('window', { okDesktop: { cliCommandName: 'openknowledge-beta' } });
    expect(okCliCommandName()).toBe('openknowledge-beta');
  });

  test('falls back to Stable for a command no channel owns', () => {
    vi.stubGlobal('window', { okDesktop: { cliCommandName: 'rm -rf' } });
    expect(okCliCommandName()).toBe('openknowledge');
  });
});
