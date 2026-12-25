import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { PresenceBar } from './PresenceBar';
import type { HumanParticipant } from './participant-model';

const PICTURE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const BROKEN_PICTURE = 'data:image/png;base64,bm90IGEgcGljdHVyZQ==';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeProvider: null,
    activePath: 'roadmap',
    systemProvider: null,
    openDocument: () => {},
    readOnlyDocument: undefined,
  }),
}));
vi.mock('./use-collaborator-follow', () => ({
  useCollaboratorFollow: () => ({ target: null, startFollowing: () => {} }),
}));

afterEach(() => {
  cleanup();
});

function person(principalId: string, name: string, image?: string): HumanParticipant {
  return {
    kind: 'human',
    clientId: principalId.length,
    user: {
      type: 'human',
      name,
      color: '#2563eb',
      tabId: `${principalId}-tab`,
      principalId,
      ...(image === undefined ? {} : { image }),
    },
    tabCount: 1,
    currentDoc: 'roadmap',
    lastActiveAt: 100,
  };
}

function showPresence(participants: readonly HumanParticipant[]) {
  return renderWithI18n(<PresenceBar current={[...participants]} crossDoc={[]} />);
}

function badge(name: string): HTMLElement {
  return screen.getByRole('button', { name: `Follow ${name}` });
}

function pictureIn(element: HTMLElement): HTMLImageElement | null {
  return element.querySelector('img');
}

async function brokenPictureFails(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = new Image();
    probe.onerror = () => resolve();
    probe.onload = () => reject(new Error('the broken picture loaded'));
    probe.src = BROKEN_PICTURE;
  });
}

test("an avatar shows the picture the brain stamped on it, and one readable initial on the person's color when there is none or it fails", async () => {
  await brokenPictureFails();
  showPresence([
    person('sam', 'Sam Lee', PICTURE),
    person('dana', 'Dana Fox'),
    person('ines', 'Ines Roy', BROKEN_PICTURE),
  ]);

  await waitFor(() => expect(pictureIn(badge('Sam Lee'))).not.toBeNull());
  expect(pictureIn(badge('Sam Lee'))?.getAttribute('src')).toBe(PICTURE);
  expect(pictureIn(badge('Sam Lee'))?.referrerPolicy).toBe('no-referrer');
  expect(badge('Sam Lee').textContent).toBe('');
  await brokenPictureFails();
  for (const [name, initial] of [
    ['Dana Fox', 'D'],
    ['Ines Roy', 'I'],
  ] as const) {
    expect(pictureIn(badge(name))).toBeNull();
    expect(badge(name).textContent).toBe(initial);
    expect(badge(name)).toHaveStyle({ backgroundColor: 'rgb(37, 99, 235)' });
    expect(screen.getByText(initial)).toHaveStyle({ color: 'rgb(255, 255, 255)' });
  }
});

describe('with the app stylesheet', () => {
  withAppStylesheet();

  test.each([
    { label: 'a wide initial', name: 'W W', initial: 'W', accessibleName: 'Follow W W' },
    { label: 'the empty-name fallback', name: '', initial: '?', accessibleName: 'Follow' },
  ])('$label fits within the avatar', async ({ name, initial, accessibleName }) => {
    showPresence([person('local', name)]);

    const avatar = screen.getByRole('button', { name: accessibleName });
    expect(avatar.textContent).toBe(initial);
    const glyph = screen.getByText(initial);
    const { fontFamily, fontSize, fontWeight } = getComputedStyle(glyph);
    await document.fonts.load(`${fontWeight} ${fontSize} ${fontFamily}`, initial);

    expect(glyph.getBoundingClientRect().width).toBeLessThanOrEqual(
      avatar.getBoundingClientRect().width,
    );
  });
});
