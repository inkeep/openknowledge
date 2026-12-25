import { expect, test } from 'vitest';
import { formatInstalls } from './format-installs';

test('install counts are shortened in the language of the interface', () => {
  expect(formatInstalls(2_732_691, 'en-US')).toBe('2.7M');
  expect(formatInstalls(2_732_691, 'de-DE')).toContain('Mio.');
});

test('with no language set yet the count still shows', () => {
  expect(formatInstalls(2_732_691, '')).not.toBe('');
});
