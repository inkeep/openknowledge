import { afterEach, expect, test, vi } from 'vitest';

class Button extends EventTarget {
  search = false;

  matches() {
    return this.search;
  }
}

afterEach(() => {
  vi.doUnmock('@inkeep/cxkit-react');
  vi.unstubAllGlobals();
  vi.resetModules();
});

test.each(['pointerenter', 'focus'])(
  '%s on Search loads the widget before activation',
  async (type) => {
    const load = vi.fn(() => ({}));
    vi.doMock('@inkeep/cxkit-react', load);
    const { listenForSearchTriggers } = await import('./search-dialog');
    const button = new Button();
    vi.stubGlobal('Element', Button);
    vi.stubGlobal('document', button);
    const stop = listenForSearchTriggers();
    stop();
    button.search = true;
    button.dispatchEvent(new Event(type));
    await vi.dynamicImportSettled();
    expect(load).not.toHaveBeenCalled();

    button.search = false;
    const cleanup = listenForSearchTriggers();
    button.dispatchEvent(new Event(type));
    await vi.dynamicImportSettled();
    expect(load).not.toHaveBeenCalled();

    button.search = true;
    button.dispatchEvent(new Event(type));
    await vi.dynamicImportSettled();
    expect(load).toHaveBeenCalledOnce();
    cleanup();
  },
);
