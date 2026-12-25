import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { readInitialMode, useEditorMode } from './use-editor-mode';

const STORAGE_KEY = 'ok-editor-mode-v1';

describe('useEditorMode through the real window', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEY);
    delete window.__OK_EDITOR_MODE__;
  });

  afterEach(() => {
    cleanup();
    localStorage.removeItem(STORAGE_KEY);
    delete window.__OK_EDITOR_MODE__;
  });

  test('a mode chosen after mount is read back when the editor pane mounts again', () => {
    localStorage.setItem(STORAGE_KEY, 'source');
    window.__OK_EDITOR_MODE__ = 'wysiwyg';
    const first = renderHook(() => useEditorMode());
    expect(first.result.current[0]).toBe('wysiwyg');

    localStorage.removeItem(STORAGE_KEY);
    act(() => first.result.current[1]('source'));
    expect(first.result.current[0]).toBe('source');
    expect(window.__OK_EDITOR_MODE__).toBe('source');
    expect(localStorage.getItem(STORAGE_KEY)).toBe('source');

    first.unmount();

    const second = renderHook(() => useEditorMode());
    expect(second.result.current[0]).toBe('source');
    second.unmount();

    delete window.__OK_EDITOR_MODE__;
    expect(renderHook(() => useEditorMode()).result.current[0]).toBe('source');
  });

  test.each([
    { preloaded: 'source', saved: 'wysiwyg', mode: 'source', warnings: 0 },
    { preloaded: 'garbage', saved: 'source', mode: 'source', warnings: 0 },
    { preloaded: undefined, saved: null, mode: 'wysiwyg', warnings: 0 },
    { preloaded: undefined, saved: 'diff', mode: 'wysiwyg', warnings: 1 },
  ])('opens in $mode with $preloaded preloaded and $saved saved', (start) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    window.__OK_EDITOR_MODE__ = start.preloaded;
    if (start.saved !== null) localStorage.setItem(STORAGE_KEY, start.saved);

    expect(readInitialMode()).toBe(start.mode);
    expect(warn).toHaveBeenCalledTimes(start.warnings);
  });
});
