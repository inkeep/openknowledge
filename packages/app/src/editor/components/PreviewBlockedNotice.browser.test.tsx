import { screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { PreviewBlockedNotice } from './PreviewBlockedNotice';

const image = (index: number) => ({ directive: 'img-src', uri: `http://a.example/${index}.png` });

test('the notice names what was blocked, and says when more was than it lists', () => {
  renderWithI18n(
    <>
      <PreviewBlockedNotice blocked={[image(1)]} truncated={false} onDismiss={() => {}} />
      <PreviewBlockedNotice
        blocked={[1, 2, 3, 4, 5, 6].map(image)}
        truncated={false}
        onDismiss={() => {}}
      />
      <PreviewBlockedNotice blocked={[1, 2].map(image)} truncated onDismiss={() => {}} />
    </>,
  );
  const [one, six, unknown] = screen.getAllByRole('status').map((notice) => within(notice));

  expect(one?.getByText(/^1 request blocked/)).toBeVisible();
  expect(one?.getByRole('listitem')).toMatchTextContent('http://a.example/1.png');
  expect(one?.getByRole('listitem')).toMatchTextContent('img-src');
  expect(one?.queryByText(/more requests were blocked/i)).toBeNull();

  expect(six?.getByText(/^6 requests blocked/)).toBeVisible();
  expect(six?.getByText(/more requests were blocked/i)).toBeVisible();

  expect(unknown?.getByText(/^More than 2 requests were blocked/)).toBeVisible();
});
