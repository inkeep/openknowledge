import { expect, test } from 'vitest';
import { parseNpmReleaseWait } from './npm-release-wait.ts';

const asked = {
  from: Date.parse('2026-12-25T00:58:25.700Z'),
  to: Date.parse('2026-12-25T00:58:26.927Z'),
};
const FIXED_DATE = 'Mon Nov 30 2026 19:00:00 GMT-0500 (Eastern Standard Time)';

test.each([
  {
    setting: 'three days, on npm 11.15 and later',
    printed: 'min-release-age=3\nbefore=null\n',
    expected: { days: 3 },
  },
  {
    setting: 'three days, on npm 11.14',
    printed:
      'min-release-age=3\nbefore=Mon Dec 21 2026 19:58:25 GMT-0500 (Eastern Standard Time)\n',
    expected: { days: 3 },
  },
  {
    setting: 'three days, on npm 11.10 to 11.13',
    printed:
      'min-release-age=null\nbefore=Mon Dec 21 2026 19:58:26 GMT-0500 (Eastern Standard Time)\n',
    expected: { days: 3 },
  },
  {
    setting: 'a day and a half, on npm 11.14',
    printed:
      'min-release-age=1.5\nbefore=Wed Dec 23 2026 07:58:26 GMT-0500 (Eastern Standard Time)\n',
    expected: { days: 1.5 },
  },
  {
    setting: 'a fixed date',
    printed: `min-release-age=null\nbefore=${FIXED_DATE}\n`,
    expected: { days: null },
  },
  {
    setting: 'both a number of days and a fixed date',
    printed: `min-release-age=3\nbefore=${FIXED_DATE}\n`,
    expected: { days: null },
  },
  {
    setting: 'no wait',
    printed: 'min-release-age=null\nbefore=null\n',
    expected: null,
  },
  {
    setting: 'zero days, on npm 11.15 and later',
    printed: 'min-release-age=0\nbefore=null\n',
    expected: null,
  },
  {
    setting: 'zero days, on npm 11.10 to 11.13',
    printed:
      'min-release-age=null\nbefore=Thu Dec 24 2026 19:58:26 GMT-0500 (Eastern Standard Time)\n',
    expected: null,
  },
  {
    setting: 'a wait this npm does not know, on npm 10',
    printed: 'min-release-age=undefined\nbefore=null\n',
    expected: null,
  },
  { setting: 'an answer without the settings', printed: '\n', expected: null },
])('reads npm’s wait: $setting', ({ printed, expected }) => {
  expect(parseNpmReleaseWait(printed, asked)).toEqual(expected);
});
