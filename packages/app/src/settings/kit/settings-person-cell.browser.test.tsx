import { render, screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { PeopleOption } from '@/components/PeopleChipsField';
import { PersonRow } from '@/components/PersonRow';
import { SettingsPersonCell } from './settings-person-cell';

describe.each([
  { label: 'SettingsPersonCell', Component: SettingsPersonCell },
  { label: 'PeopleOption', Component: PeopleOption },
  { label: 'PersonRow', Component: PersonRow },
])('$label', ({ Component }) => {
  test('shows an email used as the name once, however it is cased or spaced', () => {
    render(
      <Component
        avatar={null}
        name="  ALEX@EXAMPLE.TEST  "
        detail="alex@example.test"
        tag={null}
        status={null}
      />,
    );

    expect(screen.getAllByText(/alex@example\.test/i)).toHaveLength(1);
  });

  test('keeps the email below a distinct display name', () => {
    render(
      <Component
        avatar={null}
        name="Alex Rivera"
        detail="alex@example.test"
        tag={null}
        status={null}
      />,
    );

    expect(screen.getByText('Alex Rivera')).toBeVisible();
    expect(screen.getByText('alex@example.test')).toBeVisible();
  });
});
