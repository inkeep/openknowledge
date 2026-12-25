import { afterEach, describe, expect, test, vi } from 'vitest';
import { scheduleClipboardWrite } from './clipboard-adapter';

const LINK = 'https://openknowledge.ai/d/AAA';

function pageClipboard(writeText: (text: string) => Promise<void>) {
  vi.stubGlobal('navigator', { clipboard: { writeText } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('in the desktop app', () => {
  test('writes through the desktop bridge and touches neither page clipboard', async () => {
    const bridge = vi.fn(async (_text: string) => {});
    const pageWrite = vi.fn(async () => {});
    const execCommand = vi.fn(() => true);
    vi.stubGlobal('okDesktop', { clipboard: { writeText: bridge } });
    pageClipboard(pageWrite);
    vi.stubGlobal('document', { execCommand });

    await scheduleClipboardWrite(LINK);

    expect(bridge.mock.calls).toEqual([[LINK]]);
    expect(pageWrite).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();
  });

  test('reports a refused bridge write', async () => {
    const bridge = async () => {
      throw new Error('ipc-channel-closed');
    };
    vi.stubGlobal('okDesktop', { clipboard: { writeText: bridge } });

    await expect(scheduleClipboardWrite(LINK)).rejects.toThrow('ipc-channel-closed');
  });
});

describe('on a page with no document to copy from', () => {
  test('writes through the page clipboard', async () => {
    const pageWrite = vi.fn(async (_text: string) => {});
    pageClipboard(pageWrite);

    await scheduleClipboardWrite(LINK);

    expect(pageWrite.mock.calls).toEqual([[LINK]]);
  });

  test('reports the refusal of the page clipboard', async () => {
    pageClipboard(async () => {
      throw new DOMException('Write permission denied.', 'NotAllowedError');
    });

    await expect(scheduleClipboardWrite(LINK)).rejects.toThrow('Write permission denied.');
  });

  test('reports a page with no clipboard at all', async () => {
    vi.stubGlobal('navigator', {});

    await expect(scheduleClipboardWrite(LINK)).rejects.toThrow('clipboard API unavailable');
  });
});
