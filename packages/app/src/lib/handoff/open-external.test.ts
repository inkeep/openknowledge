import { expect, test, vi } from 'vitest';
import { openExternal } from './open-external.ts';

function pageWithLinks() {
  const link = { href: '', rel: '', click: vi.fn(), remove: vi.fn() };
  const doc = { createElement: vi.fn(() => link), body: { appendChild: vi.fn() } };
  return { link, doc: doc as unknown as Document, createElement: doc.createElement };
}

test('in the desktop app a link goes through the shell, not the page', async () => {
  const { doc, createElement } = pageWithLinks();
  const open = vi.fn(async () => {});

  expect(
    await openExternal('claude://code/new?q=x', {
      doc,
      okDesktop: { shell: { openExternal: open } },
    }),
  ).toEqual({ ok: true });

  expect(open).toHaveBeenCalledExactlyOnceWith('claude://code/new?q=x');
  expect(createElement).not.toHaveBeenCalled();
});

test('a link the shell refuses is reported with its reason', async () => {
  const refuse = async () => {
    throw new Error('scheme-not-allowed');
  };
  expect(
    await openExternal('file:///etc/passwd', { okDesktop: { shell: { openExternal: refuse } } }),
  ).toEqual({ ok: false, reason: 'dispatch-error', detail: 'scheme-not-allowed' });
});

test('in a browser tab the page follows the link once, without handing over its window', async () => {
  const { link, doc } = pageWithLinks();

  expect(await openExternal('cursor://anysphere.cursor-deeplink/prompt?text=x', { doc })).toEqual({
    ok: true,
  });

  expect(link.href).toBe('cursor://anysphere.cursor-deeplink/prompt?text=x');
  expect(link.rel).toBe('noopener noreferrer');
  expect(link.click).toHaveBeenCalledTimes(1);
  expect(link.remove).toHaveBeenCalledTimes(1);
});
