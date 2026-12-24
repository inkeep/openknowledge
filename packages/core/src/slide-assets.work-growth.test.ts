import { Session } from 'node:inspector/promises';
import { expect, test } from 'vitest';
import {
  countVisitedElements,
  startWorkProfiler,
} from '../../../test-support/work-growth.vitest.test-helper.ts';
import { parseYamlWithUniqueKeys } from './frontmatter/unique-keys.ts';
import { slideImageReferences } from './slide-assets.ts';

const uniqueKeysSource = new URL('./frontmatter/unique-keys.ts', import.meta.url).href;

function startYamlProfiler() {
  return startWorkProfiler(
    Session,
    (url) => url.includes('/node_modules/yaml/') || url === uniqueKeysSource,
  );
}

function lines(count: number, line: (index: number) => string): string {
  return Array.from({ length: count }, (_, index) => line(index)).join('');
}

const fields = (count: number) => lines(count, (index) => `k${index}: v\n`);
const definitions = (count: number) => lines(count, (index) => `[label${index}]: other.png\n`);
const footnotes = (count: number) => lines(count, (index) => `[^note${index}]: text\n`);

const SECOND_SLIDE = '---\nslides: true\n---\n# First\n\n';

test.each([
  { slide: 'first', opening: '' },
  { slide: 'later', opening: SECOND_SLIDE },
])('reads $slide slide frontmatter in work subquadratic in the keys', async ({ opening }) => {
  const measureWork = await startYamlProfiler();
  const measure = async (count: number) => {
    const deck = `${opening}---\n${fields(count)}---\n![Photo](photo.png)\n`;
    const { result, ran, work } = await measureWork(() => slideImageReferences(deck));
    expect(result).toMatchObject([{ href: 'photo.png' }]);
    expect(ran).toContain('parseDocument');
    return work;
  };
  await measure(250);
  const small = await measure(250);
  const large = await measure(1_000);
  expect(large).toBeGreaterThan(small);
  expect(large / small, `${small} to ${large}`).toBeLessThanOrEqual((1_000 / 250) ** 1.5);
});

test('reads the first slide frontmatter once', async () => {
  const yaml = fields(500);
  const deck = `---\n${yaml}---\n![Photo](photo.png)\n`;
  const measureWork = await startYamlProfiler();
  slideImageReferences(deck);
  const once = await measureWork(() => parseYamlWithUniqueKeys(yaml));
  const whole = await measureWork(() => slideImageReferences(deck));
  expect(once.result.errors).toEqual([]);
  expect(whole.result).toMatchObject([{ href: 'photo.png' }]);
  expect(whole.work / once.work, `${once.work} to ${whole.work}`).toBeLessThan(1.5);
});

const PHOTO = '![Photo][photo]';
const PHOTO_DEFINITION = '[photo]: photo.png\n';

test.each([
  {
    label: 'slides that each define a label',
    deck: (count: number) =>
      `${PHOTO}\n\n${PHOTO_DEFINITION}${definitions(count)}${lines(
        count,
        (index) => `\n---\n\n![Own][own${index}]\n\n[own${index}]: own.png\n`,
      )}`,
    images: (count: number) => ['photo.png', ...Array.from({ length: count }, () => 'own.png')],
  },
  {
    label: 'closing brackets beside their definitions',
    deck: (count: number) =>
      `${PHOTO} ${'[text] '.repeat(count)}\n\n${PHOTO_DEFINITION}${definitions(count)}`,
    images: () => ['photo.png'],
  },
  {
    label: 'closing brackets on a slide without definitions',
    deck: (count: number) =>
      `${PHOTO} ${'[text] '.repeat(count)}\n\n---\n\n${PHOTO_DEFINITION}${definitions(count)}`,
    images: () => ['photo.png'],
  },
  {
    label: 'full references to missing labels',
    deck: (count: number) =>
      `${PHOTO} ${'[text][missing] '.repeat(count)}\n\n${PHOTO_DEFINITION}${definitions(count)}`,
    images: () => ['photo.png'],
  },
  {
    label: 'footnote calls beside footnote definitions',
    deck: (count: number) =>
      `${PHOTO} ${'[^missing] '.repeat(count)}\n\n${PHOTO_DEFINITION}\n${footnotes(count)}`,
    images: () => ['photo.png'],
  },
])('$label keep label lookups subquadratic', async ({ deck, images }) => {
  const measure = (count: number) =>
    countVisitedElements(() => {
      expect(slideImageReferences(deck(count)).map((image) => image.href)).toEqual(images(count));
    });
  const small = await measure(50);
  const large = await measure(400);
  expect(large).toBeGreaterThan(small);
  expect(large / small, `${small} to ${large}`).toBeLessThanOrEqual((400 / 50) ** 1.5);
});
