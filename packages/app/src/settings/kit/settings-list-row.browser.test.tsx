import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { SettingsRowLabel } from './settings-action-row';
import { SettingsLinkRow, SettingsList } from './settings-list-row';

afterEach(cleanup);

describe('SettingsList rows', () => {
  test('rows are items of the named list', () => {
    render(
      <SettingsList label="Storage by project">
        {['One', 'Two'].map((name) => (
          <SettingsLinkRow
            key={name}
            render={({ children, ...props }) => (
              <a {...props} href="#storage">
                {children}
              </a>
            )}
            value="3 GB"
          >
            <SettingsRowLabel label={name} />
          </SettingsLinkRow>
        ))}
      </SettingsList>,
    );

    const list = screen.getByRole('list', { name: 'Storage by project' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
  });

  test('a link row is one link holding its name, its value and its own handler', async () => {
    const opened = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    render(
      <SettingsList label="Projects">
        <SettingsLinkRow
          render={({ children, ...props }) => (
            <a {...props} href="#specs" onClick={opened}>
              {children}
            </a>
          )}
          value="9 GB"
        >
          <SettingsRowLabel label="Product specs" description="Mia Park" />
        </SettingsLinkRow>
      </SettingsList>,
    );

    const link = screen.getByRole('link', { name: /Product specs/ });
    expect(link.getAttribute('href')).toBe('#specs');
    expect(link.textContent).toContain('Mia Park');

    await userEvent.click(screen.getByText('9 GB'));
    expect(opened).toHaveBeenCalledOnce();
  });
});
