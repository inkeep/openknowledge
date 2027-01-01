import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { copyLinkForHash } from '@/lib/document-link';
import { HeadingAnchors } from './heading-anchors';
import { HeadingCopyLink } from './heading-copy-link';

vi.mock('@/lib/document-link', () => ({ copyLinkForHash: vi.fn() }));

function openHeading(documentPath: string, content = '<h2>Intro</h2><p>Body</p>') {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, HeadingAnchors, HeadingCopyLink.configure({ documentPath })],
    content,
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
    vi.mocked(copyLinkForHash).mockClear();
  });
  const find = (selector: string) => {
    const element = host.querySelector<HTMLElement>(selector);
    if (element === null) throw new Error(`the page shows no ${selector}`);
    return element;
  };
  return { editor, heading: find('h2'), body: find('p'), link: () => find('.ok-heading-link') };
}

test('pointing at a heading shows a # that copies its link and stays out of the text', async () => {
  const { editor, heading, body, link } = openHeading('guides/setup.md');
  const shown = () => getComputedStyle(link()).opacity;
  await userEvent.hover(body);
  await expect.poll(shown).toBe('0');
  expect(getComputedStyle(link(), '::before').content).toBe('"#"');
  const address = location.href;

  await userEvent.hover(heading);
  await expect.poll(shown).toBe('1');
  await userEvent.click(link());
  expect(copyLinkForHash).toHaveBeenCalledExactlyOnceWith('#/guides/setup.md#intro');
  expect(location.href).toBe(address);

  await userEvent.click(heading);
  await userEvent.keyboard('{End} edited');
  expect(editor.getText({ blockSeparator: '\n' })).toBe('Intro edited\nBody');
  expect(heading.querySelectorAll('.ok-heading-link')).toHaveLength(1);
  link().click();
  expect(copyLinkForHash).toHaveBeenLastCalledWith('#/guides/setup.md#intro-edited');
});

test('the copy link of a page the listing has not named yet addresses its own file', () => {
  openHeading('drafts/unlisted.mdx').link().click();
  expect(copyLinkForHash).toHaveBeenCalledExactlyOnceWith('#/drafts/unlisted.mdx#intro');
});

const NOTED = '<h2>Costs <span data-comment-mark>ask Ana</span></h2><p>Body</p>';

test.each([
  { page: NOTED, name: 'costs' },
  { page: `${NOTED}<h2>Costs</h2>`, name: 'costs-ask-ana' },
])('the link of a heading with a note opens it again: $name', ({ page, name }) => {
  openHeading('trip.md', page).link().click();
  expect(copyLinkForHash).toHaveBeenCalledExactlyOnceWith(`#/trip.md#${name}`);
});
