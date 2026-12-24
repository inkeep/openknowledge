import { test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectFindClearsFirstHeading } from './find-above-heading.test-helper';

test('Find stays above the first heading and its active match on a desktop window', () =>
  expectFindClearsFirstHeading({ width: 1440, height: 900 }, () =>
    userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}'),
  ));
