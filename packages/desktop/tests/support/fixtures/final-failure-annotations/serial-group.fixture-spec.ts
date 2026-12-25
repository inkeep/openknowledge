import { test } from '@playwright/test';

test.describe.configure({ mode: 'serial' });

test('passes at once and fails when its group runs again', () => {
  if (test.info().retry === 1) throw new Error('the repeat of the group fails');
});

test('fails its first try, then passes', () => {
  if (test.info().retry === 0) throw new Error('the first try fails');
});
