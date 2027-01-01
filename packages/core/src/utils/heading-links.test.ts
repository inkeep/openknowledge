import { getSchema } from '@tiptap/core';
import { Node } from '@tiptap/pm/model';
import { expect, test } from 'vitest';
import { sharedExtensions } from '../extensions/shared.ts';
import { MarkdownManager } from '../markdown/index.ts';
import { findMarkdownHeading, headingsToLink, shownHeadingIn } from './heading-links.ts';
import { extractHeadings } from './heading-scan.ts';

test.each([
  { headings: ['Costs %%ask Ana%%'], links: [{ text: 'Costs', slug: 'costs', opens: 0 }] },
  { headings: ['%%ask Ana%% Costs'], links: [{ text: 'Costs', slug: 'costs', opens: 0 }] },
  { headings: ['Dates <!-- old plan -->'], links: [{ text: 'Dates', slug: 'dates', opens: 0 }] },
  { headings: ['In %%old%% May'], links: [{ text: 'In May', slug: 'in-may', opens: 0 }] },
  {
    headings: ['[Plan %%old%%](Plan.md)'],
    links: [{ text: '[Plan %%old%%](Plan.md)', slug: 'plan-old', alias: 'Plan', opens: 0 }],
  },
  {
    headings: ['Paid %%$5%% #tag'],
    links: [{ text: 'Paid %%$5%% #tag', slug: 'paid-5', alias: 'Paid #tag', opens: 0 }],
  },
  { headings: ['%%only a note%%', 'Costs'], links: [{ text: 'Costs', slug: 'costs', opens: 1 }] },
  {
    headings: ['Use `%%x%%` here', 'Costs %% of all'],
    links: [
      { text: 'Use `%%x%%` here', slug: 'use-x-here', opens: 0 },
      { text: 'Costs %% of all', slug: 'costs-of-all', opens: 1 },
    ],
  },
  {
    headings: ['Costs %%ask Ana%%', 'Costs'],
    links: [
      { text: 'Costs %%ask Ana%%', slug: 'costs-ask-ana', alias: 'Costs', opens: 0 },
      { text: 'Costs', slug: 'costs', opens: 1 },
    ],
  },
  {
    headings: ['Costs', 'Costs %%ask Ana%%', 'Costs 1'],
    links: [
      { text: 'Costs', slug: 'costs', opens: 0 },
      { text: 'Costs %%ask Ana%%', slug: 'costs-ask-ana', alias: 'Costs', opens: 1 },
      { text: 'Costs 1', slug: 'costs-1', opens: 2 },
    ],
  },
  {
    headings: ['Costs %%ask Ana%%', 'Costs %%ask Bo%%'],
    links: [
      { text: 'Costs %%ask Ana%%', slug: 'costs-ask-ana', alias: 'Costs', opens: 0 },
      { text: 'Costs %%ask Bo%%', slug: 'costs-ask-bo', alias: 'Costs', opens: 1 },
    ],
  },
  {
    headings: ['Costs %%draft%% #travel', 'Costs: travel %%ask Bo%%'],
    links: [
      { text: 'Costs %%draft%% #travel', slug: 'costs-draft', alias: 'Costs #travel', opens: 0 },
      {
        text: 'Costs: travel %%ask Bo%%',
        slug: 'costs-travel-ask-bo',
        alias: 'Costs: travel',
        opens: 1,
      },
    ],
  },
  {
    headings: ['Costs %%a%%', 'Costs %%b%%', 'Costs 1 %%c%%'],
    links: [
      { text: 'Costs %%a%%', slug: 'costs-a', alias: 'Costs', opens: 0 },
      { text: 'Costs %%b%%', slug: 'costs-b', alias: 'Costs', opens: 1 },
      { text: 'Costs 1 %%c%%', slug: 'costs-1-c', alias: 'Costs 1', opens: 2 },
    ],
  },
  {
    headings: [
      '[Rates](fx.md) &euro;',
      'Rates (Euro) %%new%%',
      'Ages 10~12 and 13~15',
      'Ages 10–12 and 13–15 %%new%%',
    ],
    links: [
      { text: '[Rates](fx.md) &euro;', slug: 'rates-euro', opens: 0 },
      { text: 'Rates (Euro) %%new%%', slug: 'rates-euro-new', alias: 'Rates (Euro)', opens: 1 },
      { text: 'Ages 10~12 and 13~15', slug: 'ages-1012-and-1315', opens: 2 },
      {
        text: 'Ages 10–12 and 13–15 %%new%%',
        slug: 'ages-10-12-and-13-15-new',
        alias: 'Ages 10–12 and 13–15',
        opens: 3,
      },
    ],
  },
  {
    headings: ['Nodejs %%draft%%', 'Node.js'],
    links: [
      { text: 'Nodejs %%draft%%', slug: 'nodejs-draft', alias: 'Nodejs', opens: 0 },
      { text: 'Node.js', slug: 'node-js', opens: 1 },
    ],
  },
  {
    headings: ['[2026] %%late%%', '[2026]'],
    links: [
      { text: '[2026] %%late%%', slug: '2026-late', opens: 0 },
      { text: '[2026]', slug: '2026', opens: 1 },
    ],
  },
  {
    headings: ['[Plan][p] %%old%%'],
    links: [{ text: '[Plan][p] %%old%%', slug: 'plan-p-old', alias: 'Plan', opens: 0 }],
  },
  {
    headings: ['Costs ![](pay.png) %%old%%', 'Costs %%new%%'],
    links: [
      { text: 'Costs ![](pay.png) %%old%%', slug: 'costs-old', opens: 0 },
      { text: 'Costs %%new%%', slug: 'costs-new', alias: 'Costs', opens: 1 },
    ],
  },
  {
    headings: [
      '<a href="pay.md">Costs</a>',
      'Costs %%new%%',
      'Fares ![[pay.png]]',
      'Fares %%new%%',
    ],
    links: [
      { text: '<a href="pay.md">Costs</a>', slug: 'a-href-pay-md-costs-a', opens: 0 },
      { text: 'Costs %%new%%', slug: 'costs-new', alias: 'Costs', opens: 1 },
      { text: 'Fares ![[pay.png]]', slug: 'fares-pay-png', opens: 2 },
      { text: 'Fares %%new%%', slug: 'fares-new', alias: 'Fares', opens: 3 },
    ],
  },
  {
    headings: ['[[Trip|Trip plans]] %%draft%%', '[[Costs|%%ask%% Costs]]'],
    links: [
      { text: '[[Trip|Trip plans]] %%draft%%', slug: 'draft', alias: 'Trip plans', opens: 0 },
      { text: '[[Costs|%%ask%% Costs]]', slug: 'ask-costs', alias: 'Costs', opens: 1 },
    ],
  },
  {
    headings: [
      'Costs ![Map](map.png) #travel',
      'Costs: travel %%ask Bo%%',
      'Install [[Guide#Windows]]',
      'Install Guide: Windows %%new%%',
      'Fares $x^2$ #rail',
      'Fares: rail %%new%%',
    ],
    links: [
      { text: 'Costs ![Map](map.png) #travel', slug: 'costs', opens: 0 },
      {
        text: 'Costs: travel %%ask Bo%%',
        slug: 'costs-travel-ask-bo',
        alias: 'Costs: travel',
        opens: 1,
      },
      { text: 'Install [[Guide#Windows]]', slug: 'install', opens: 2 },
      {
        text: 'Install Guide: Windows %%new%%',
        slug: 'install-guide-windows-new',
        alias: 'Install Guide: Windows',
        opens: 3,
      },
      { text: 'Fares $x^2$ #rail', slug: 'fares', opens: 4 },
      { text: 'Fares: rail %%new%%', slug: 'fares-rail-new', alias: 'Fares: rail', opens: 5 },
    ],
  },
  {
    headings: [
      'Rates &euro; #travel',
      'Rates (Euro) Travel %%new%%',
      '[API][v2]',
      'API v2 %%new%%',
    ],
    links: [
      { text: 'Rates &euro; #travel', slug: 'rates-euro', opens: 0 },
      {
        text: 'Rates (Euro) Travel %%new%%',
        slug: 'rates-euro-travel-new',
        alias: 'Rates (Euro) Travel',
        opens: 1,
      },
      { text: '[API][v2]', slug: 'api-v2', opens: 2 },
      { text: 'API v2 %%new%%', slug: 'api-v2-new', alias: 'API v2', opens: 3 },
    ],
  },
  {
    headings: ['H~2~O %%new%%'],
    links: [{ text: 'H~2~O %%new%%', slug: 'h2o-new', alias: 'H2O', opens: 0 }],
  },
  {
    headings: ['Costs #trip', 'Costs ![[pay.png]]', 'Costs 1 %%new%%'],
    links: [
      { text: 'Costs #trip', slug: 'costs', opens: 0 },
      { text: 'Costs ![[pay.png]]', slug: 'costs-pay-png', opens: 1 },
      { text: 'Costs 1 %%new%%', slug: 'costs-1-new', alias: 'Costs 1', opens: 2 },
    ],
  },
  {
    headings: ['R&amp;D < 5 | 6 %%check%%', 'R&amp;D < 5 | 6'],
    links: [
      { text: 'R&amp;D < 5 | 6 %%check%%', slug: 'r-amp-d-5-6-check', opens: 0 },
      { text: 'R&amp;D < 5 | 6', slug: 'r-amp-d-5-6', opens: 1 },
    ],
  },
])(
  '$headings: each link opens its heading, named by its words where no other reads the same, and so does the earlier one',
  ({ headings, links }) => {
    const page = headings.map((text) => `## ${text}\n\nWords.\n`).join('\n');
    const read = extractHeadings(page);
    const opens = (anchor: string) =>
      read.findIndex((heading) => heading === findMarkdownHeading(read, anchor, page));

    const offered = headingsToLink(read).map((link) => ({ ...link, opens: opens(link.slug) }));

    expect(offered).toEqual(links.map((link) => ({ level: 2, ...link })));
    expect(read.map(({ slug }) => opens(slug))).toEqual(read.map((_, at) => at));
  },
);

test.each([
  ['Costs %%see **Ana** or [Bo](bo.md)%%', 'costs'],
  ['Costs %%**ask Ana**%%', 'costs'],
  ['Costs %%[ask Ana](plan.md)%%', 'costs'],
  ['Costs <!-- [ask Ana](plan.md) -->', 'costs'],
  ['Costs <!--ask Ana--!>', 'costs'],
  ['**%%ask Ana%% April** budget', 'april-budget'],
  ['**April** budget %%ask Ana%%', 'april-budget'],
  ['April %%**ask Ana**%%**budget**', null],
  ['[[Trip]] %%ask Ana%%', 'trip'],
  ['Save 50%% off %%**ask Ana**%%', 'save-50-off'],
  ['Rates %%**discount 50%% for Ana**%%', 'rates'],
  ['[Train](rail.md) fares %%ask Ana%%', null],
  ['Train fares %%ask Ana%% #tag', null],
  ['Train [[Fares]] %%ask Ana%%', null],
  ['R&amp;D %%ask Ana%%', null],
  ['Content %%ask Ana%%', null],
  ['[Train][rail] fares %%ask Ana%%', null],
  ['Costs', null],
])('the page and its Markdown give "%s" the same name', (text, name) => {
  const page = `## ${text}\n\nWords.\n\n[rail]: rail.md\n`;
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const heading = Node.fromJSON(getSchema(sharedExtensions), manager.parse(page)).child(0);
  const [read] = extractHeadings(page);

  expect(shownHeadingIn(heading, manager)?.certainName ?? null).toBe(name);
  expect(headingsToLink([read])[0].slug).toBe(name ?? read.slug);
});

test.each([
  'Costs <@usr_123456789abc> %%old%%',
  'Costs ![](pay.png) %%old%%',
  'Costs ![[pay.png]] %%old%%',
  'Costs ![<@usr_123456789abc>](map.png) %%old%%',
  'Costs [![](badge.png)](pay.md) %%old%%',
  'Costs [](pay.md) %%old%%',
  '<a href="pay.md">Costs</a> %%old%%',
  'Costs {/* ask Bo */} %%old%%',
  'Costs $x^2$ %%old%%',
  'Costs [[Team|&lt;@usr_123456789abc&gt;]] %%old%%',
])('a link to "%s", which holds more than words, keeps its earlier address', (text) => {
  const page = `## ${text}\n\nWords.\n`;
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const heading = Node.fromJSON(getSchema(sharedExtensions), manager.parse(page)).child(0);
  const [read] = extractHeadings(page);
  const earlierOnes = { label: undefined, certainName: null };

  expect(shownHeadingIn(heading, manager)).toMatchObject(earlierOnes);
  expect(headingsToLink([read])).toMatchObject([{ slug: read.slug, alias: undefined }]);
});

test('a heading whose note mentions a linked page is found by its words on a page that defines it', () => {
  const page = '## [Plan][p] %%old%%\n\nWords.\n\n[p]: Plan.md\n';
  const read = extractHeadings(page);
  expect(findMarkdownHeading(read, 'Plan', page)).toBe(read[0]);
});
