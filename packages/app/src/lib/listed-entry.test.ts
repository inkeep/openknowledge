import { expect, test } from 'vitest';
import { isPagePath, pageExtensionOf } from './listed-entry';

test.each([
  ['notes/plan.md', '.md'],
  ['notes/plan.MDX', '.MDX'],
  ['beta.md.md', '.md'],
  ['config.yaml', ''],
])(
  '%s has the page extension "%s", as its path spells it, and is a page if it has one',
  (path, extension) => {
    expect(pageExtensionOf(path)).toBe(extension);
    expect(isPagePath(path)).toBe(extension !== '');
  },
);
