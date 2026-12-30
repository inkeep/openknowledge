import { screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { emulateComputerLocale } from '../../tests/foundation/computer-locale.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ReadonlyPropertyPanel } from './ReadonlyPropertyPanel';

describe('ReadonlyPropertyPanel', () => {
  test('renders a Properties row per frontmatter key with its value', () => {
    const { container } = renderWithI18n(
      <ReadonlyPropertyPanel
        text={'---\nname: my-skill\ndescription: does a thing\nchapter: 03\n---\n\n# Body\n'}
      />,
    );
    expect(screen.getByTestId('readonly-property-panel')).toBeTruthy();
    expect(screen.getByText('name')).toBeTruthy();
    expect(screen.getByText('description')).toBeTruthy();
    const nameValue = container.querySelector(
      '[data-testid="readonly-property-value"][data-key="name"]',
    );
    expect(nameValue?.textContent).toBe('my-skill');
    const descValue = container.querySelector(
      '[data-testid="readonly-property-value"][data-key="description"]',
    );
    expect(descValue?.textContent).toBe('does a thing');
    const digits = container.querySelector(
      '[data-testid="readonly-property-value"][data-key="chapter"]',
    );
    expect(digits?.textContent).toBe('03');
    expect(container.querySelector('input, textarea')).toBeNull();
  });

  test('shows a number with the decimal sign of the computer, and text as it stands', async () => {
    await emulateComputerLocale('de-DE');
    renderWithI18n(<ReadonlyPropertyPanel text={'---\nweight: 72.125\nversion: "1.5"\n---\n'} />);
    const values = screen.getAllByTestId('readonly-property-value');
    expect(values.map((value) => value.textContent)).toEqual(['72,125', '1.5']);
  });

  test('renders nothing when the file has no frontmatter', () => {
    const { container } = renderWithI18n(
      <ReadonlyPropertyPanel text={'# Just a body\n\nNo YAML here.\n'} />,
    );
    expect(screen.queryByTestId('readonly-property-panel')).toBeNull();
    expect(container.firstChild).toBeNull();
  });

  test('nested-object values fall back to the read-only complex preview', () => {
    renderWithI18n(
      <ReadonlyPropertyPanel
        text={'---\nname: foo\nmetadata:\n  version: 1\n  stage: beta\n---\n\n# Body\n'}
      />,
    );
    expect(screen.getByTestId('complex-value-widget')).toBeTruthy();
  });
});
