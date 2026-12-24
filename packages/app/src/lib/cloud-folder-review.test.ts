import { describe, expect, test } from 'vitest';
import {
  missingVariantCopy,
  reviewFailureCopy,
  reviewFreshnessNote,
  reviewStaleReasonCopy,
} from './cloud-folder-review';

describe('missingVariantCopy', () => {
  test('names a missing operation variant by its published spelling', () => {
    expect(missingVariantCopy('document_delete')).toBe('Deleting documents');
    expect(missingVariantCopy('asset_rename')).toBe('Renaming attachments');
  });

  test('shows a variant this version does not name as it arrived', () => {
    expect(missingVariantCopy('a-later-variant')).toBe('a-later-variant');
  });
});

describe('what to do when a review could not be checked or applied', () => {
  test.each([
    ['local-unreadable', 'read'],
    ['cloud-unavailable', 'Check your connection'],
    ['authentication-required', 'Sign in again'],
    ['admission-changed', 'Check the ignore rules and file access'],
    ['held', 'pause'],
    ['unsupported-local-choice', 'choice'],
    ['registration-incompatible', 'Update OpenKnowledge'],
    ['registration-refused', 'register'],
    ['start-failed', 'Try again'],
    ['cloud-access-refused', 'Check your brain access'],
    ['client-update-required', 'Update OpenKnowledge'],
    ['binding-refused', 'Contact support'],
    ['cloud-incompatible', 'contact support'],
    ['cloud-refused', 'Check your brain in the cloud'],
    ['registration-pending', 'retries automatically'],
    ['folder-unavailable', 'Restore access to the folder'],
    ['check-failed', "review couldn't be checked"],
    ['cloud-retryable', 'Wait'],
  ] as const)('%s names its own next step', (code, remedy) => {
    expect(reviewFailureCopy(code)).toContain(remedy);
  });

  test('a typed cause speaks before the folder being missing', () => {
    const unchecked = { checked: false, why: 'root-unavailable' } as const;
    expect(reviewFreshnessNote({ ...unchecked, failureCode: 'cloud-unavailable' })).toBe(
      reviewFailureCopy('cloud-unavailable'),
    );
    expect(reviewFreshnessNote(unchecked)).toContain('folder is missing');
  });

  test.each([
    ['too-large', 'Undo'],
    ['busy', 'Wait'],
    ['missing', 'Restore'],
    ['unsupported', 'Update'],
    ['unanswered', 'check again'],
    ['renamed-document-also-edited', 'Undo'],
    ['linking-document-also-changed', 'Undo'],
    ['unknown', 'Undo'],
  ] as const)(
    'a link that could not be followed (%s) names its file and a next step the dialog offers',
    (reason, step) => {
      const path = 'notes/renamed.md';
      const copy = reviewStaleReasonCopy({
        code: 'dependencies-incomplete',
        subject: path,
        dependency: { path, reason },
      });
      expect(copy).toContain(path);
      expect(copy).toContain(step);
      expect(copy, 'the dialog has no Refresh button').not.toContain('Refresh');
      expect(copy, 'the internal code').not.toContain(`(${reason})`);
    },
  );
});
