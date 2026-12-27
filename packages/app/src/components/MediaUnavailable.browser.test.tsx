import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { MediaUnavailable } from './MediaUnavailable';
import { CouldNotLoadFile } from './ViewerStatusPane';

afterEach(cleanup);

test('a long file name leaves Retry inside a narrow pane', () => {
  renderWithI18n(
    <div style={{ width: 240 }}>
      <MediaUnavailable
        onRetry={() => {}}
        message={<CouldNotLoadFile fileName="quarterly_report_final_version_for_review.pdf" />}
      />
    </div>,
  );

  const notice = screen.getByRole('alert').getBoundingClientRect();
  const retry = screen.getByRole('button', { name: 'Retry' }).getBoundingClientRect();
  expect(retry.right).toBeLessThanOrEqual(notice.right);
});
