import { expect } from 'vitest';
import { escapeRegExp } from '../packages/core/src/util/escape-regexp.ts';

export function quotedTextMatching(text: string, prefix = '', suffix = '') {
  const start = /[^\n]*`([\w-]+-[\da-f]{8})`[^\n]*\n\n\1\n/;
  return expect.stringMatching(
    new RegExp(
      `^${escapeRegExp(prefix)}${start.source}${escapeRegExp(text)}\\n\\1${escapeRegExp(suffix)}$`,
    ),
  );
}

export function withoutQuoteFrames(prompt: string, expectedCount: number): string {
  let count = 0;
  const content = prompt.replace(
    /^.*`([\w-]+-[\da-f]{8})`.*\n\n\1\n([\s\S]*?)\n\1$/gm,
    (_, _marker, text: string) => {
      count++;
      return text;
    },
  );
  expect(count).toBe(expectedCount);
  return content;
}
