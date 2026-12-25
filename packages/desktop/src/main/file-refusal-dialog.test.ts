import { SingleFileNotFoundError } from '@inkeep/openknowledge-server';
import type { BrowserWindow, MessageBoxOptions } from 'electron';
import { describe, expect, test } from 'vitest';
import { createFileRefusalDialog } from './file-refusal-dialog.ts';

const LINE_BREAK_OR_DIRECTION_CONTROL =
  /[\n\r\u0085\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

const WINDOW = { isDestroyed: () => false } as BrowserWindow;

function refusal(platform: NodeJS.Platform = 'linux', parent: BrowserWindow | null = null) {
  const shown: MessageBoxOptions[] = [];
  const refuse = createFileRefusalDialog({
    dialog: {
      showMessageBox: async (first: BrowserWindow | MessageBoxOptions, second?: object) => {
        shown.push((second ?? first) as MessageBoxOptions);
        return { response: 0, checkboxChecked: false };
      },
    },
    parent: () => parent,
    platform,
  });
  const detail = (path: string) => {
    const cause = new SingleFileNotFoundError(path);
    refuse(path, cause.message, cause);
    return shown.at(-1)?.detail ?? '';
  };
  return { refuse, shown, detail };
}

describe('the dialog for a file the app could not open', () => {
  test('shows an ordinary path and reason as they are, one under the other', () => {
    expect(refusal().detail('/Users/me/Notes/plan.md')).toBe(
      '/Users/me/Notes/plan.md\n\nFile not found: /Users/me/Notes/plan.md',
    );
  });

  test('a path from a link cannot add lines or reverse text, itself or where the reason repeats it', () => {
    const path = '/tmp/a.md\n\nYour computer needs an update\u2028\u202egnp.exe';
    const [shownPath, reason, ...rest] = refusal().detail(path).split('\n\n');
    expect(rest).toEqual([]);
    expect(shownPath).toBe(
      '/tmp/a.md\\u000a\\u000aYour computer needs an update\\u2028\\u202egnp.exe',
    );
    expect(reason).toBe(`File not found: ${shownPath}`);
    expect(`${shownPath}${reason}`).not.toMatch(LINE_BREAK_OR_DIRECTION_CONTROL);
  });

  test('a very long path is cut short in both places and keeps its start and its end', () => {
    const shown = refusal()
      .detail(`/start/${'deep/'.repeat(5000)}end.md`)
      .split('\n\n');
    expect(shown).toHaveLength(2);
    for (const part of shown) {
      expect(part).toContain('/start/');
      expect(part).toContain('end.md');
      expect(part.length).toBeLessThan(1_100);
    }
  });

  test.each([
    { platform: 'darwin', missing: true, type: 'info' },
    { platform: 'darwin', missing: false, type: 'error' },
    { platform: 'win32', missing: true, type: 'error' },
  ] as const)(
    'attached to a window on $platform, a missing file ($missing) is shown as $type',
    ({ platform, missing, type }) => {
      const { refuse, shown } = refusal(platform, WINDOW);
      refuse('/a.md', 'No.', missing ? new SingleFileNotFoundError('/a.md') : null);
      expect(shown).toMatchObject([{ type, message: 'Cannot open this file' }]);
    },
  );
});
