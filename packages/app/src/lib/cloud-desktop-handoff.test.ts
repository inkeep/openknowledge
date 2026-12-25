import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { cloudDesktopHandoffUrl, isCloudDesktopBrowser } from './cloud-desktop-handoff';

describe('Cloud desktop handoff', () => {
  test.each([
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32', 0],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 0],
    ['Mozilla/5.0 (X11; Linux x86_64)', 'Linux x86_64', 5],
  ])('offers the OpenKnowledge app on desktop %s', (userAgent, platform, maxTouchPoints) => {
    expect(isCloudDesktopBrowser({ userAgent, platform, maxTouchPoints })).toBe(true);
  });
  test.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile', 'iPhone', 5],
    ['Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l', 5],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', 'MacIntel', 5],
    ['unknown platform', '', 0],
  ])(
    'leaves mobile and unsupported clients browser-only %s',
    (userAgent, platform, maxTouchPoints) => {
      expect(isCloudDesktopBrowser({ userAgent, platform, maxTouchPoints })).toBe(false);
    },
  );
  test.each([
    { mobile: true, platform: 'Linux' },
    { mobile: false, platform: 'Android' },
    { mobile: false, platform: 'iOS' },
  ])('keeps mobile client hints browser-only with a desktop Linux UA %j', (userAgentData) => {
    expect(
      isCloudDesktopBrowser({
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
        platform: 'Linux x86_64',
        maxTouchPoints: 5,
        userAgentData,
      }),
    ).toBe(false);
  });
  test('links to the brain by its id and the page by its file path, extension included, with its heading when one is named', () => {
    const brainId = '11111111-2222-3333-4444-555555555555';
    const link = 'openknowledge://open?brain=https%3A%2F%2Fapp.openknowledge.com%2Fbrains%2F';
    const linkTo = (path: string, anchor?: string) =>
      cloudDesktopHandoffUrl(
        'https://app.openknowledge.com',
        brainId,
        storedDocumentPath(path),
        anchor,
      );
    expect(linkTo('guides/setup.md')).toBe(`${link}${brainId}&path=guides%2Fsetup.md`);
    expect(linkTo('guides/setup.mdx', 'launch-gates')).toBe(
      `${link}${brainId}&path=guides%2Fsetup.mdx&anchor=launch-gates`,
    );
  });
  test('does not construct a link before brain bootstrap or for local HTTP pages', () => {
    expect(
      cloudDesktopHandoffUrl('https://app.openknowledge.com', null, storedDocumentPath('notes.md')),
    ).toBeNull();
    expect(
      cloudDesktopHandoffUrl(
        'http://localhost:5173',
        '11111111-2222-3333-4444-555555555555',
        storedDocumentPath('notes.md'),
      ),
    ).toBeNull();
    expect(
      cloudDesktopHandoffUrl(
        'https://app.openknowledge.com',
        '11111111-2222-3333-4444-555555555555',
        null,
      ),
    ).toBeNull();
  });
});
