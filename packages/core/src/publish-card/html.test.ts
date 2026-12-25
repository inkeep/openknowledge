import rehypeParse from 'rehype-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { expect, test } from 'vitest';
import { publishCardHtml } from './html.ts';

function textOnCard(title: string, description: string): string[] {
  const card = publishCardHtml(title, description, { 300: 'light.woff', 500: 'medium.woff' });
  const shown: string[] = [];
  visit(
    unified().use(rehypeParse, { fragment: true }).parse(card),
    'text',
    (text, _index, parent) => {
      if (parent?.type !== 'element' || parent.tagName !== 'style') shown.push(text.value);
    },
  );
  return shown;
}

test('the link preview card reads the brand, that it is a page, its title and its description', () => {
  expect(textOnCard('Onboarding guide', 'The first week at Acme, step by step.')).toEqual([
    'OpenKnowledge',
    'Page',
    'Onboarding guide',
    'The first week at Acme, step by step.',
  ]);
});

test('the link preview card shows markup in a title as it was typed, and nothing under it without a description', () => {
  expect(textOnCard('Write <b> as &lt;b&gt;', '')).toEqual([
    'OpenKnowledge',
    'Page',
    'Write <b> as &lt;b&gt;',
  ]);
});
