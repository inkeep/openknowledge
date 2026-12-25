import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DocPanel } from '@/components/DocPanel';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activePath: 'notes' }),
}));

function heldUntilAborted(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const signal = input instanceof Request ? input.signal : init?.signal;
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function panel(isCollapsed: boolean) {
  return (
    <div className="h-[32rem]">
      <DocPanel
        documentPath="notes"
        isSourceMode={false}
        activeTab="timeline"
        onActiveTabChange={() => {}}
        isCollapsed={isCollapsed}
      />
    </div>
  );
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(heldUntilAborted));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('DocPanel page Timeline', () => {
  test('shows its loading rows only while the panel is expanded', async () => {
    const loadingRows = () => document.querySelectorAll('[data-slot="skeleton"]').length;
    const view = renderWithI18n(panel(true));
    await screen.findByTestId('timeline-restore-unsettled');
    expect(loadingRows()).toBe(0);

    view.rerender(panel(false));

    expect(loadingRows()).toBeGreaterThan(0);

    view.rerender(panel(true));

    expect(loadingRows()).toBe(0);
  });
});
