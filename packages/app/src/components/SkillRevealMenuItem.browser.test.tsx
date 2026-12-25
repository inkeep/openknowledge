import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillRevealMenuItem } from './skill-actions';

const showItemInFolder = vi.fn();

function setBridge(platform: 'darwin' | 'win32' | 'linux' | null) {
  if (platform === null) {
    Reflect.deleteProperty(window, 'okDesktop');
    return;
  }
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { platform, shell: { showItemInFolder } },
  });
}

async function renderItem(absolutePath: string | undefined) {
  renderWithI18n(
    <DropdownMenu open>
      <DropdownMenuTrigger />
      <DropdownMenuContent>
        <SkillRevealMenuItem absolutePath={absolutePath} />
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  await screen.findByRole('menu');
}

describe('SkillRevealMenuItem', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setBridge('darwin');
  });

  afterEach(() => {
    cleanup();
    setBridge(null);
  });

  test('reveals the given path when clicked', async () => {
    await renderItem('/Users/tester/.claude/skills/demo/SKILL.md');

    await userEvent.click(screen.getByText('Reveal in Finder'));

    expect(showItemInFolder).toHaveBeenCalledWith('/Users/tester/.claude/skills/demo/SKILL.md');
  });

  test('is left out where the path is unknown or there is no desktop app to reveal through', async () => {
    await renderItem(undefined);
    expect(screen.queryByRole('menuitem')).toBeNull();
    cleanup();

    setBridge(null);
    await renderItem('/Users/tester/.claude/skills/demo/SKILL.md');
    expect(screen.queryByRole('menuitem')).toBeNull();
  });

  test('names the file manager of each platform', async () => {
    for (const [platform, label] of [
      ['win32', 'Reveal in File Explorer'],
      ['linux', 'Open containing folder'],
    ] as const) {
      setBridge(platform);
      await renderItem('/home/tester/.claude/skills/demo/SKILL.md');
      expect(screen.getByRole('menuitem', { name: label })).toBeVisible();
      cleanup();
    }
  });
});
