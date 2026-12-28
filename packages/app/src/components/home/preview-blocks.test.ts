import { resolveHeadingMentions } from '@inkeep/openknowledge-core/utils/heading-scan';
import { describe, expect, test } from 'vitest';
import { previewBlocks } from './preview-blocks';

describe('previewBlocks', () => {
  test('reads headings, paragraphs, list items and tasks without their markup', () => {
    const markdown = [
      '---',
      'title: Handbook',
      '---',
      '# Team **handbook**',
      '',
      'How we [work](https://example.com) together,',
      'day to day.',
      '',
      '## Onboarding ##',
      '- Read the `README`',
      '* Meet [[people/ada|Ada]]',
      '- [ ] Set up your laptop',
      '- [x] Get a badge',
      '- [ ]',
      '- [x] &#x20;',
      '1. First week',
      '2. [X]  ',
    ].join('\n');
    expect(previewBlocks(markdown)).toEqual([
      { kind: 'h1', text: 'Team handbook' },
      { kind: 'p', text: 'How we work together, day to day.' },
      { kind: 'h2', text: 'Onboarding' },
      { kind: 'li', text: 'Read the README' },
      { kind: 'li', text: 'Meet Ada' },
      { kind: 'task', text: 'Set up your laptop', done: false },
      { kind: 'task', text: 'Get a badge', done: true },
      { kind: 'task', text: '', done: false },
      { kind: 'task', text: '', done: true },
      { kind: 'li', text: 'First week' },
      { kind: 'task', text: '', done: true },
    ]);
  });

  test('shows the slides of a deck without their settings, however long its header is', () => {
    const deck = [
      '---',
      'slides: true',
      ...Array.from({ length: 200 }, (_, i) => `note${i}: later`),
      '---',
      '# Orbit',
      '',
      '---',
      'layout: center',
      '---',
      '',
      'Satellites',
    ].join('\n');
    expect(previewBlocks(deck)).toEqual([
      { kind: 'h1', text: 'Orbit' },
      { kind: 'p', text: 'Satellites' },
    ]);
  });

  test('shows a heading that is underlined as the page does', () => {
    const markdown = [
      'Rollout',
      'plan',
      '=======',
      'Ship to a tenth  ',
      'of the **teams**',
      '---',
      'Then to everybody.',
      '',
      '---',
      'Ask Ada.',
    ].join('\n');
    expect(previewBlocks(markdown)).toEqual([
      { kind: 'h1', text: 'Rollout plan' },
      { kind: 'h2', text: 'Ship to a tenth of the teams' },
      { kind: 'p', text: 'Then to everybody.' },
      { kind: 'p', text: 'Ask Ada.' },
    ]);
    expect(previewBlocks('Rollout for <@usr_7km2xp9qa4ls>  \nplan\n---', 14, () => 'Ada')).toEqual([
      { kind: 'h2', text: 'Rollout for Ada plan' },
    ]);
  });

  test('skips code blocks, tables, rules and images', () => {
    const markdown = [
      '# Notes',
      '```ts',
      'const secret = 1;',
      '```',
      '| a | b |',
      '| - | - |',
      '',
      'Type | Note',
      '--- | ---',
      '`string \\| null` | may be empty',
      '---',
      '![[diagram.png]]',
      'Done.',
    ].join('\n');
    expect(previewBlocks(markdown)).toEqual([
      { kind: 'h1', text: 'Notes' },
      { kind: 'p', text: 'Done.' },
    ]);
  });

  test('shows what follows a table, and lines over dashes that make no table', () => {
    const table = 'Type | Note\n--- | ---\none | two\n';
    const task = { kind: 'task', text: 'Yes | no', done: false };
    const heading = { kind: 'h2', text: 'Setup | Troubleshooting' };
    expect(previewBlocks(`${table}## Setup | Troubleshooting\n${table}- [ ] Yes | no`)).toEqual([
      heading,
      task,
    ]);
    expect(previewBlocks('Yes | no\n--- | --- | ---')).toEqual([
      { kind: 'p', text: 'Yes | no --- | --- | ---' },
    ]);
    expect(previewBlocks('Opening remarks.\n> | --- |')).toEqual([
      { kind: 'p', text: 'Opening remarks. | --- |' },
    ]);
    expect(previewBlocks('Name|\\|\n--- | ---\none | two')).toEqual([]);
  });

  test('keeps words in angle brackets and leaves out tags, as a link card does', () => {
    expect(previewBlocks('Returns Vec<String> as <b>one\nlist</b>.')).toEqual([
      { kind: 'p', text: 'Returns Vec<String> as one list.' },
    ]);
    const mention = '<@usr_7km2xp9qa4ls>';
    expect(
      previewBlocks(`Ask ${mention} for a <name>, written \`${mention}\`.`, 14, () => 'Ada'),
    ).toEqual([{ kind: 'p', text: `Ask Ada for a <name>, written ${mention}.` }]);
  });

  test('previews a document that opens with an image as its first paragraph', () => {
    const markdown = ['![Team photo at the offsite](./team.png)', '', 'How we work together.'].join(
      '\n',
    );
    expect(previewBlocks(markdown)).toEqual([{ kind: 'p', text: 'How we work together.' }]);
  });

  test('leaves out a line that holds only images', () => {
    const markdown = [
      '# Handbook',
      '![Team photo](./team.png) ![Logo](./logo.png "Our logo")',
      '',
      'How we work together.',
      '[![Build status](https://ci.example/badge.svg)](https://ci.example)',
      '- ![Icon](./icon.png)',
      '- Read the guide',
    ].join('\n');
    expect(previewBlocks(markdown)).toEqual([
      { kind: 'h1', text: 'Handbook' },
      { kind: 'p', text: 'How we work together.' },
      { kind: 'li', text: 'Read the guide' },
    ]);
  });

  test('keeps the alt text of an image inside a line of text', () => {
    expect(previewBlocks('Meet the team ![Team photo](./team.png) at the offsite.')).toEqual([
      { kind: 'p', text: 'Meet the team Team photo at the offsite.' },
    ]);
  });

  test('stops after the limit', () => {
    const markdown = Array.from({ length: 30 }, (_, index) => `- item ${index}`).join('\n');
    expect(previewBlocks(markdown, 5)).toHaveLength(5);
  });

  test('gives nothing for an empty document', () => {
    expect(previewBlocks('---\ntitle: x\n---\n\n')).toEqual([]);
  });

  test.each([
    ['four spaces', '    '],
    ['a tab', '\t'],
  ])('resolves mention names in nested bullets indented with %s', (_label, indentation) => {
    const name = 'Ada *Lovelace* & <Team>';
    const markdown = [
      '- Team **handbook**',
      '  - [Contacts](https://example.com/contacts)',
      `${indentation}- Ask **<@usr_7km2xp9qa4ls>** about the \`release\``,
    ].join('\n');

    expect(resolveHeadingMentions(markdown, () => name)).toContain(`Ask **${name}**`);

    const blocks = previewBlocks(markdown, 14, () => name);

    expect.soft(blocks).toEqual([
      { kind: 'li', text: 'Team handbook' },
      { kind: 'li', text: 'Contacts' },
      { kind: 'li', text: `Ask ${name} about the release` },
    ]);
    expect(blocks.map((block) => block.text).join('\n')).not.toContain('<@');
  });
});

test('page previews leave out comments before reading headings and tasks', () => {
  expect(previewBlocks('<!--\n# Draft\n-->\n- [ ] Read %%note%% this')).toEqual([
    { kind: 'task', done: false, text: 'Read this' },
  ]);
});

test('a divider below an opening comment does not hide the first words', () => {
  expect(previewBlocks('<!-- Draft -->\n---\nOpening.\n\n---\n\nLater.')).toEqual([
    { kind: 'p', text: 'Opening.' },
    { kind: 'p', text: 'Later.' },
  ]);
});
