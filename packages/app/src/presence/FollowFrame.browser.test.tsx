import { screen } from '@testing-library/react';
import { assert, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { FollowFrame } from './FollowFrame';
import type { HumanParticipant } from './participant-model.ts';
import { useCollaboratorFollow } from './use-collaborator-follow.ts';

const person: HumanParticipant = {
  kind: 'human',
  clientId: 7,
  user: { type: 'human', name: 'Keen Rabbit', color: '#FFD2C7', tabId: 'tab-7' },
  tabCount: 1,
  currentDoc: 'notes.md',
  lastActiveAt: 100,
};

withAppStylesheet();

function Harness() {
  const follow = useCollaboratorFollow({
    activeProvider: null,
    systemProvider: null,
    activePath: 'notes.md',
    openDocument: () => {},
  });
  return (
    <>
      <Button data-presence-badge="human" onClick={() => follow.startFollowing(person)}>
        Follow
      </Button>
      <div
        data-slot="pane-card"
        data-pane="editor"
        style={{ position: 'relative', width: 400, height: 160, marginTop: 32 }}
      >
        <FollowFrame />
      </div>
    </>
  );
}

test('the frame names the person you follow in their color, until a press on its pill ends it', async () => {
  const { container } = renderWithI18n(<Harness />);
  const frameShown = () => container.querySelector<HTMLElement>('[data-follow-frame]');
  expect(frameShown()).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();

  await page.getByRole('button', { name: 'Follow', exact: true }).click();

  const pill = page.getByRole('button', { name: 'Stop following Keen Rabbit' });
  await expect.element(pill).toBeVisible();
  const frame = frameShown();
  const panel = container.querySelector<HTMLElement>('[data-pane="editor"]');
  assert(frame && panel, 'the frame and editor card are mounted');
  expect(frame).toHaveStyle({ borderColor: 'rgb(255, 210, 199)' });
  expect(frame.getAttribute('aria-hidden')).toBe('true');
  const { x, y, width, height } = frame.getBoundingClientRect();
  const card = panel.getBoundingClientRect();
  expect(width).toBeGreaterThan(0);
  expect([x, y, width, height]).toEqual([card.x, card.y, card.width, card.height]);
  await expect.element(pill).toHaveTextContent('Following Keen Rabbit');
  await expect.element(pill).toHaveStyle({ backgroundColor: 'rgb(255, 210, 199)' });
  await expect.element(pill).toHaveAttribute('data-follow-target-doc', 'notes.md');
  expect(screen.getByRole('status')).toHaveTextContent('Following Keen Rabbit');

  await pill.click();

  await expect.poll(frameShown).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});
