import { describe, expect, test } from 'vitest';
import { terminalCommandFor, windowsTerminalCommandFor } from './terminal-command-events';

describe('terminalCommandFor', () => {
  test('resolves a registered id to its POSIX command line', () => {
    expect(terminalCommandFor('git-status')).toBe('git status');
  });

  test('resolves nothing for an id outside the union', () => {
    expect(terminalCommandFor('rm -rf /')).toBeUndefined();
    expect(terminalCommandFor('constructor')).toBeUndefined();
    expect(terminalCommandFor('__proto__')).toBeUndefined();
  });

  test('keeps the Windows command structured until shell composition', () => {
    expect(windowsTerminalCommandFor('git-status')).toEqual({
      executable: 'git',
      args: ['status'],
    });
    expect(windowsTerminalCommandFor('npm publish')).toBeUndefined();
  });
});
