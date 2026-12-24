import { expect, test } from 'vitest';
import { notificationInterrupts } from './interrupts.ts';

test.each([
  ['document_shared', 'document', true],
  ['comment_mention', 'comment_thread', true],
  ['comment_reply', 'comment_thread', true],
  ['membership_added', 'brain', true],
  ['membership_added', 'workspace', false],
  ['invitation_accepted', 'invitation', false],
] as const)('a new %s notification about a %s shows a toast: %s', (eventName, kind, shows) => {
  expect(notificationInterrupts({ eventName, subject: { kind } })).toBe(shows);
});
