import { expect, test } from 'vitest';
import { readWithinHangLimit } from '../../../test-support/hang-limit.test-helper.ts';
import { MAX_FM_REGION_BYTES } from './bridge/frontmatter-region.ts';
import { slideImageReferences } from './slide-assets.ts';

test('extracts image references and source offsets without interpreting code, math or frontmatter as images', () => {
  const content =
    '---\ntitle: "![Title](title.png)"\n---\n![Direct](direct.png)\n\n![Alias][pic]\n\n[pic]: alias.png\n\n$![Math](math.png)$\n\n```md\n![Code](code.png)\n```\n';
  const images = slideImageReferences(content);
  expect(images.map((image) => image.href)).toEqual(['direct.png', 'alias.png']);
  expect(images.map((image) => content.slice(image.start, image.end))).toEqual([
    '![Direct](direct.png)',
    '![Alias][pic]',
  ]);
  expect(slideImageReferences('![Missing][nope]')).toEqual([]);
});

test('splits carriage-return-only decks so frontmatter images stay excluded and reused labels resolve per slide', () => {
  const withFrontmatter =
    '---\rslides: true\rtitle: "![Title](missing.png)"\r---\r# Slide\r![Body](body.png)';
  const firstImages = slideImageReferences(withFrontmatter);
  expect(firstImages.map((image) => image.href)).toEqual(['body.png']);
  expect(withFrontmatter.slice(firstImages[0]?.start, firstImages[0]?.end)).toBe(
    '![Body](body.png)',
  );

  const reusedLabel =
    '---\rslides: true\r---\r![One][pic]\r\r[pic]: one.png\r---\r![Two][pic]\r\r[pic]: two.png';
  const secondImages = slideImageReferences(reusedLabel);
  expect(secondImages.map((image) => image.href)).toEqual(['one.png', 'two.png']);
  expect(secondImages.map((image) => reusedLabel.slice(image.start, image.end))).toEqual([
    '![One][pic]',
    '![Two][pic]',
  ]);
});

test('handles long unclosed carriage-return runs and Unicode line separators in frontmatter openers linearly', () => {
  const longCr = `---${'\r'.repeat(200_000)}![Photo](photo.png)`;
  expect(slideImageReferences(longCr).map((image) => image.href)).toEqual(['photo.png']);

  const withLineSep =
    '---\nslides: true\n---\n# One\n\n---\u2028\n![Photo](photo.png) and --- text';
  expect(slideImageReferences(withLineSep).map((image) => image.href)).toEqual(['photo.png']);
});

test('reference images preserve the first definition and its title', () => {
  const content = '![Caption][pic]\n\n[pic]: first.png "Image title"\n[pic]: second.png\n';
  expect(slideImageReferences(content)).toMatchObject([
    { href: 'first.png', title: 'Image title', alt: 'Caption' },
  ]);
});

test('table pipes split cells before code exemptions, matching the supported renderer', () => {
  const content =
    '| A | B | C | D |\n| --- | --- | --- | --- |\n| `x | ![Image](table.png) ` | y | z |';
  const images = slideImageReferences(content);
  expect(images.map((image) => image.href)).toEqual(['table.png']);
  expect(content.slice(images[0]?.start, images[0]?.end)).toBe('![Image](table.png)');
  expect(
    slideImageReferences('| A | B |\n| --- | --- |\n| `x \\| ![Image](table.png)` | y |'),
  ).toEqual([]);
});

test('ignores definitions inside later slide frontmatter and resolves body definitions across slides', () => {
  const content = [
    '---',
    'slides: true',
    '---',
    '# Comparison',
    '',
    '![Old](/old.png) ![New](/new.png) ![Cross][logo]',
    '',
    '---',
    'description: |',
    '',
    '  [logo]: /old.png',
    '',
    '  ~~~',
    '---',
    '# Selected',
    '',
    '![Logo][logo]',
    '',
    '---',
    '',
    '[logo]: /new.png',
    '',
  ].join('\n');
  const images = slideImageReferences(content);
  expect(images.map((image) => image.href)).toEqual([
    '/old.png',
    '/new.png',
    '/new.png',
    '/new.png',
  ]);
  expect(content.slice(images[2]?.start, images[2]?.end)).toBe('![Cross][logo]');
  expect(content.slice(images[3]?.start, images[3]?.end)).toBe('![Logo][logo]');
});

test('keeps indented examples out of deck-wide fallback, retains final slide images without blank lines, and matches Slidev indented fences', () => {
  const indentedFallback = [
    '---',
    'slides: true',
    '---',
    '',
    '    [logo]: old.png',
    '',
    '# First',
    '',
    '---',
    '',
    '![Logo][logo]',
    '',
    '---',
    '',
    '[logo]: new.png "New"',
    '',
  ].join('\n');
  expect(slideImageReferences(indentedFallback)).toMatchObject([{ href: 'new.png', title: 'New' }]);

  const finalWithoutBlank = '---\nslides: true\n---\n# First\n\n---\n# Last\n\n![Plot](plot.png)\n';
  expect(slideImageReferences(finalWithoutBlank).map((image) => image.href)).toEqual(['plot.png']);

  const indentedCodeFence = [
    '---',
    'slides: true',
    '---',
    '# Example',
    '',
    '    ```',
    '---',
    '',
    '    ![Example](example.png)',
    '    ```',
    '',
  ].join('\n');
  expect(slideImageReferences(indentedCodeFence)).toEqual([]);

  const tildeWithoutOuterDef =
    '---\nslides: true\n---\n# Demo\n\n![Logo][logo]\n\n~~~text\n---\n\n[logo]: old.png\n\n~~~\n';
  expect(slideImageReferences(tildeWithoutOuterDef)).toEqual([]);

  const inlineClosedFinalMetadata =
    '---\nslides: true\n---\n# First\n\n---\ndescription: "![Example](missing.png)"---\n# Last\n\n![Kept](kept.png)\n';
  expect(slideImageReferences(inlineClosedFinalMetadata).map((image) => image.href)).toEqual([
    'kept.png',
  ]);
  for (const openerEnding of ['\r\n', '\r\r\n', '\r']) {
    const crInlineClosed = `---\nslides: true\n---\n# First\n\n---${openerEnding}description: "![Example](missing.png)"---\n# Last\n\n![Kept](kept.png)\n`;
    expect(slideImageReferences(crInlineClosed).map((image) => image.href)).toEqual(['kept.png']);
  }

  const longerBacktickFence = [
    '---',
    'slides: true',
    '---',
    '````md',
    '```',
    '---',
    '',
    '![Example](example.png)',
    '````',
    '',
    '![Real](real.png)',
    '',
  ].join('\n');
  expect(slideImageReferences(longerBacktickFence).map((image) => image.href)).toEqual([
    'real.png',
  ]);

  const localExampleBeforeShared = [
    '---',
    'slides: true',
    '---',
    '    [logo]: example.png',
    '',
    '[logo]: shared.png "Shared"',
    '',
    '---',
    '',
    '![Logo][logo]',
    '',
  ].join('\n');
  expect(slideImageReferences(localExampleBeforeShared)).toMatchObject([
    { href: 'shared.png', title: 'Shared' },
  ]);

  const separatorInsideIndentedExample = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '---',
    '',
    '# Assets',
    '',
    '    ```',
    '---',
    '    ```',
    '',
    '[logo]: primary.png "A---B"',
    '',
    '[logo]: backup.png',
    '',
  ].join('\n');
  expect(slideImageReferences(separatorInsideIndentedExample)).toMatchObject([
    { href: 'primary.png', title: 'A---B' },
  ]);

  const blankAfterIndentedSeparator = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '---',
    '',
    '# Assets',
    '',
    '    ```',
    '---',
    '',
    '    ```',
    '',
    '[logo]: primary.png "A---B"',
    '',
    '[logo]: backup.png',
    '',
  ].join('\n');
  expect(slideImageReferences(blankAfterIndentedSeparator)).toMatchObject([
    { href: 'primary.png', title: 'A---B' },
  ]);

  const tildeClosedInSlidePreamble = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '~~~text',
    '---',
    '',
    '[logo]: example.png',
    '',
    '---',
    'description: |',
    '  ~~~',
    '---',
    '',
    '[logo]: real.png',
    '',
    '~~~text',
    'sample',
    '~~~',
    '',
  ].join('\n');
  expect(slideImageReferences(tildeClosedInSlidePreamble).map((image) => image.href)).toEqual([
    'real.png',
  ]);

  const yamlCommentBoundary = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '---',
    'title: Assets # ---',
    'description: |',
    '',
    '  [logo]: example.png',
    '',
    '---',
    '',
    '[logo]: real.png',
    '',
  ].join('\n');
  expect(slideImageReferences(yamlCommentBoundary).map((image) => image.href)).toEqual([
    'example.png',
  ]);

  const indentedBacktickCloser = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '```md',
    '---',
    '',
    '[logo]: example.png',
    '  ```',
    '',
    '---',
    '',
    '[logo]: real.png "Real"',
    '',
  ].join('\n');
  expect(slideImageReferences(indentedBacktickCloser)).toMatchObject([
    { href: 'real.png', title: 'Real' },
  ]);

  const commentWithTildes = [
    '---',
    'slides: true',
    '---',
    '<!--',
    '~~~text',
    '-->',
    '',
    '![Logo][logo]',
    '',
    '---',
    '',
    '[logo]: logo.png',
    '',
  ].join('\n');
  expect(slideImageReferences(commentWithTildes).map((image) => image.href)).toEqual(['logo.png']);

  const completedListTildes = [
    '---',
    'slides: true',
    '---',
    '- ~~~text',
    '  sample',
    '  ~~~',
    '',
    '![Logo][logo]',
    '',
    '---',
    '',
    '[logo]: logo.png',
    '',
  ].join('\n');
  expect(slideImageReferences(completedListTildes).map((image) => image.href)).toEqual([
    'logo.png',
  ]);

  const unfinishedTildeFallback = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '~~~text',
    '---',
    '',
    '[logo]: logo.png',
    '',
  ].join('\n');
  expect(slideImageReferences(unfinishedTildeFallback).map((image) => image.href)).toEqual([
    'logo.png',
  ]);

  const tildeClosedInNote = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '~~~text',
    '---',
    '<!--',
    '~~~',
    '-->',
    '---',
    '',
    '[logo]: logo.png',
    '',
  ].join('\n');
  expect(slideImageReferences(tildeClosedInNote).map((image) => image.href)).toEqual(['logo.png']);

  const nbspAfterTilde = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '~~~text',
    '---',
    '',
    '~~~\u00A0',
    '[logo]: example.png',
    '~~~',
    '',
    '---',
    '',
    '[logo]: real.png',
    '',
  ].join('\n');
  expect(slideImageReferences(nbspAfterTilde).map((image) => image.href)).toEqual(['real.png']);

  const unfinishedBeforeCompleteTilde = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '```text',
    '---',
    '',
    '~~~text',
    '---',
    '',
    '[logo]: example.png',
    '~~~',
    '',
    '---',
    '',
    '[logo]: real.png',
    '',
  ].join('\n');
  expect(slideImageReferences(unfinishedBeforeCompleteTilde).map((image) => image.href)).toEqual([
    'real.png',
  ]);

  const listCodeBeforeDefinition = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '---',
    '',
    '10. ~~~text',
    '    sample',
    '    ~~~',
    '    [logo]: logo.png',
    '',
  ].join('\n');
  expect(slideImageReferences(listCodeBeforeDefinition).map((image) => image.href)).toEqual([
    'logo.png',
  ]);

  const indentedTildeAfterSplitCloser = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '~~~text',
    '---',
    '[logo]: example.png',
    '~~~',
    '    ~~~text',
    '',
    '[logo]: real.png',
    '',
  ].join('\n');
  expect(slideImageReferences(indentedTildeAfterSplitCloser).map((image) => image.href)).toEqual([
    'real.png',
  ]);

  const inlineHeaderWithDefinition = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '---',
    'title: "Assets"---',
    '',
    '[logo]: logo.png',
    '',
    '---',
    '',
    '![Also](logo.png)',
    '',
  ].join('\n');
  expect(slideImageReferences(inlineHeaderWithDefinition).map((image) => image.href)).toEqual([
    'logo.png',
    'logo.png',
  ]);

  const bareCrCloserAtEof =
    '---\nslides: true\n---\n![Logo][logo]\n\n~~~text\n---\n\n[logo]: example.png\r~~~';
  expect(slideImageReferences(bareCrCloserAtEof)).toEqual([]);

  const noteOnFenceLine = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '~~~text',
    '~~~ <!-- note -->',
    '---',
    '',
    '[logo]: old.png',
    '',
    '~~~',
    '',
    '---',
    '',
    '[logo]: new.png',
    '',
  ].join('\n');
  expect(slideImageReferences(noteOnFenceLine).map((image) => image.href)).toEqual(['new.png']);

  const malformedHeaderWithQuotedDelimiter = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '---',
    'title: "Road---map"',
    'description: |',
    '',
    '  [logo]: example.png',
    '',
    'title: Duplicate',
    '---',
    '',
    '[logo]: real.png',
    '',
  ].join('\n');
  expect(
    slideImageReferences(malformedHeaderWithQuotedDelimiter).map((image) => image.href),
  ).toEqual(['real.png']);

  const unquotedInlineHeaderClose = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '---',
    'title: Assets---',
    '',
    '[logo]: logo.png',
    '',
    '---',
    '',
    '![Also](logo.png)',
    '',
  ].join('\n');
  expect(slideImageReferences(unquotedInlineHeaderClose).map((image) => image.href)).toEqual([
    'logo.png',
    'logo.png',
  ]);

  const renderedFenceAfterSplit = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '~~~text',
    '---',
    '',
    '~~~',
    '    ~~~text',
    '[logo]: example.png',
    '~~~',
    '',
    '---',
    '',
    '[logo]: real.png',
    '',
  ].join('\n');
  expect(slideImageReferences(renderedFenceAfterSplit).map((image) => image.href)).toEqual([
    'real.png',
  ]);

  const interiorBomAfterCloser = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '~~~text',
    '---',
    '',
    '~~~',
    '\uFEFF[logo]: example.png',
    '',
    '---',
    '',
    '[logo]: real.png',
    '',
  ].join('\n');
  expect(slideImageReferences(interiorBomAfterCloser).map((image) => image.href)).toEqual([
    'real.png',
  ]);

  const shorterTildeInsideFourTildeFence = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '~~~~text',
    '---',
    '',
    '~~~',
    '---',
    '',
    '[logo]: example.png',
    '~~~~~',
    '',
    '---',
    '',
    '[logo]: real.png',
    '',
  ].join('\n');
  expect(slideImageReferences(shorterTildeInsideFourTildeFence).map((image) => image.href)).toEqual(
    ['real.png'],
  );

  const emptyCommentInlineHeader = [
    '---',
    'slides: true',
    '---',
    '# Intro',
    '',
    '---',
    '# Gallery ---',
    '',
    '@team',
    '',
    '![Plot](plot.png)',
    '',
    '---',
    '',
    '# End',
    '',
  ].join('\n');
  expect(slideImageReferences(emptyCommentInlineHeader).map((image) => image.href)).toEqual([
    'plot.png',
  ]);

  const explicitNullInlineHeader = [
    '---',
    'slides: true',
    '---',
    '# Intro',
    '',
    '---',
    'null---',
    '',
    '@team',
    '',
    '![Plot](plot.png)',
    '',
    '---',
    '',
    '# End',
    '',
  ].join('\n');
  expect(slideImageReferences(explicitNullInlineHeader).map((image) => image.href)).toEqual([
    'plot.png',
  ]);

  const noteOpeningFence = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '# Agenda <!--',
    '~~~text',
    'sample',
    '~~~ -->',
    '---',
    '',
    '[logo]: primary.png',
    '',
    '~~~text',
    'another sample',
    '~~~',
    '',
    '---',
    '',
    '[logo]: backup.png',
    '',
  ].join('\n');
  expect(slideImageReferences(noteOpeningFence).map((image) => image.href)).toEqual([
    'primary.png',
  ]);

  const emptyCommentHeadingImage = [
    '---',
    'slides: true',
    '---',
    '# Intro',
    '',
    '---',
    '# Gallery ---',
    '',
    '# ![Plot](plot.png)',
    '',
    'Caption: Overview',
    '',
    '---',
    '',
    '# End',
    '',
  ].join('\n');
  expect(slideImageReferences(emptyCommentHeadingImage).map((image) => image.href)).toEqual([
    'plot.png',
  ]);

  const emptyFlowMapInlineHeader = [
    '---',
    'slides: true',
    '---',
    '# Intro',
    '',
    '---',
    '{} # ---',
    '',
    '# ![Plot](plot.png)',
    '',
    '---',
    '',
    '# End',
    '',
  ].join('\n');
  expect(slideImageReferences(emptyFlowMapInlineHeader).map((image) => image.href)).toEqual([
    'plot.png',
  ]);

  for (const falseCloser of ['  literal ~~~', '    ~~~', '  > ~~~']) {
    const mixedLineEndingTildes = [
      '---',
      'slides: true',
      '---',
      '![Logo][logo]',
      '',
      '  ~~~text',
      '  one\r  ',
      falseCloser,
      '---',
      '',
      '[logo]: old.png',
      '',
      '~~~',
      '',
      '---',
      '',
      '[logo]: new.png',
      '',
    ].join('\n');
    expect(slideImageReferences(mixedLineEndingTildes).map((image) => image.href)).toEqual([
      'new.png',
    ]);
  }

  for (const listTail of ['    ~~~~', '  one\r  \n  literal ~~~~']) {
    const listIndentedCloserAfterSplit = [
      '---',
      'slides: true',
      '---',
      '![Logo][logo]',
      '',
      '~~~text',
      '---',
      '',
      '- ~~~~text',
      '  ~~~',
      '  [logo]: example.png',
      listTail,
      '',
      '---',
      '',
      '[logo]: real.png',
      '',
    ].join('\n');
    expect(slideImageReferences(listIndentedCloserAfterSplit).map((image) => image.href)).toEqual([
      'real.png',
    ]);
  }

  const sameSlideDefinitionAfterRenderedFence = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '~~~text',
    '---',
    '',
    '~~~',
    '<!--',
    '~~~',
    '-->',
    '',
    '[logo]: real.png',
    '',
  ].join('\n');
  expect(
    slideImageReferences(sameSlideDefinitionAfterRenderedFence).map((image) => image.href),
  ).toEqual(['real.png']);

  const indentedFenceOpener = [
    '---',
    'slides: true',
    '---',
    '    ```text',
    '[logo]: old.png',
    '```',
    '',
    '---',
    '',
    '![Logo][logo]',
    '',
    '---',
    '',
    '[logo]: new.png "New"',
    '',
  ].join('\n');
  expect(slideImageReferences(indentedFenceOpener)).toMatchObject([
    { href: 'new.png', title: 'New' },
  ]);

  const localOnlyLeadingIndented = [
    '---',
    'slides: true',
    '---',
    '    [local]: local.png',
    '',
    '![Local][local] ![Shared][shared]',
    '',
    '---',
    '',
    '[shared]: shared.png',
    '',
  ].join('\n');
  expect(slideImageReferences(localOnlyLeadingIndented).map((image) => image.href)).toEqual([
    'local.png',
    'shared.png',
  ]);
});

test('resolves images on a slide after an unfinished fence and trims leading slide indentation', () => {
  const content = [
    '---',
    'slides: true',
    '---',
    '    ![Lead](lead.png)',
    '',
    '```text',
    '![Example](example.png)',
    '',
    '---',
    '',
    '![Plot][plot]',
    '',
    '[plot]: plot.png',
    '',
  ].join('\n');
  const images = slideImageReferences(content);
  expect(images.map((image) => image.href)).toEqual(['lead.png', 'plot.png']);
  expect(images.map((image) => content.slice(image.start, image.end))).toEqual([
    '![Lead](lead.png)',
    '![Plot][plot]',
  ]);
});
test.each([' \n', ' \r\n', '\n', '\t', ' '])(
  'finds the image after a footnote body with %j between its bracket and caret',
  (between) => {
    const content = `[^a]:![${between}^a]\n\n![Plot](plot.png)\n`;
    const images = readWithinHangLimit(() => slideImageReferences(content));
    expect(images.map((image) => content.slice(image.start, image.end))).toEqual([
      '![Plot](plot.png)',
    ]);
  },
);

test('full, collapsed and shortcut references read slide definitions before deck definitions', () => {
  const content = [
    '---',
    'slides: true',
    '---',
    '![Full][logo] ![Side  View][] ![plan]',
    '',
    '[logo]: shared.png "Shared"',
    '[side view]: side.png',
    '[Plan]: plan.png',
    '',
    '---',
    '',
    '![Full][LOGO] ![side view][] ![PLAN] ![Missing][none] ![Missing][] ![Missing] `![Code][logo]`',
    '',
    '```md',
    '![Fence][logo]',
    '```',
    '',
    '[logo]: local.png',
    '[logo]: repeated.png',
    '',
    '---',
    '',
    '> ![Full][logo]',
    '',
  ].join('\n');
  const images = slideImageReferences(content);
  expect(
    images.map(({ href, alt, title, start, end }) => [content.slice(start, end), href, alt, title]),
  ).toEqual([
    ['![Full][logo]', 'shared.png', 'Full', 'Shared'],
    ['![Side  View][]', 'side.png', 'Side  View', null],
    ['![plan]', 'plan.png', 'plan', null],
    ['![Full][LOGO]', 'local.png', 'Full', null],
    ['![side view][]', 'side.png', 'side view', null],
    ['![PLAN]', 'plan.png', 'PLAN', null],
    ['![Full][logo]', 'shared.png', 'Full', 'Shared'],
  ]);
});

test.each([
  {
    label: 'a closing comment is a note',
    body: 'Body <!--\n\n![Note](note.png)\n\n-->\n',
    images: [],
  },
  {
    label: 'text after a comment keeps its images',
    body: 'Body <!--\n\n![Kept](kept.png)\n\n--> after\n',
    images: ['kept.png'],
  },
  {
    label: 'only the last of two adjacent comments is a note',
    body: 'Body <!--\n\n![First](first.png)\n\n--><!--\n\n![Last](last.png)\n\n-->\n',
    images: ['first.png'],
  },
  {
    label: 'an opener inside an open comment does not start a second one',
    body: 'Body <!--\n\n![Outer](outer.png)\n\nand <!--\n\n![Inner](inner.png)\n\n-->\n',
    images: [],
  },
  {
    label: 'an opener that shares its dashes with an arrow stays open',
    body: 'Body <!-->\n\n![Note](note.png)\n\n-->\n',
    images: [],
  },
  {
    label: 'an unclosed comment keeps its images',
    body: 'Body <!--\n\n![Open](open.png)\n',
    images: ['open.png'],
  },
  {
    label: 'an unclosed comment after a closed one keeps its images',
    body: 'Body <!-- closed --> and <!--\n\n![Open](open.png)\n',
    images: ['open.png'],
  },
])('$label', ({ body, images }) => {
  expect(slideImageReferences(body).map((image) => image.href)).toEqual(images);
});

const titleOfBytes = (bytes: number, letter = 'x') => {
  const width = new TextEncoder().encode(letter).byteLength;
  const room = bytes - 'title: \n'.length;
  return `title: ${letter.repeat(room / width)}${'x'.repeat(room % width)}\n`;
};

test.each([
  { size: 'at the limit', yaml: titleOfBytes(MAX_FM_REGION_BYTES), images: ['photo.png'] },
  { size: 'one byte over the limit', yaml: titleOfBytes(MAX_FM_REGION_BYTES + 1), images: [] },
  {
    size: 'over the limit only in bytes',
    yaml: titleOfBytes(MAX_FM_REGION_BYTES + 2, 'é'),
    images: [],
  },
])('a header $size that closes mid-line is read as a header: $images', ({ yaml, images }) => {
  for (const opening of ['', '---\nslides: true\n---\n# First\n\n']) {
    const content = `${opening}---\n${yaml}--- ![Photo](photo.png)\n---\n# Next\n`;
    expect(slideImageReferences(content).map((image) => image.href)).toEqual(images);
  }
});

test('a header over the limit that closes on its own line still leaves the slide images readable', () => {
  const yaml = `${titleOfBytes(MAX_FM_REGION_BYTES + 1)}image: "![Header](header.png)"\n`;
  for (const opening of ['', '---\nslides: true\n---\n# First\n\n']) {
    const content = `${opening}---\n${yaml}---\n![Photo](photo.png)\n`;
    const images = slideImageReferences(content);
    expect(images.map((image) => image.href)).toEqual(['photo.png']);
    expect(content.slice(images[0]?.start, images[0]?.end)).toBe('![Photo](photo.png)');
  }
});

test('a first-slide header over the limit that closes on its own line does not end at an inner ---', () => {
  const commentBody = `${'# a'.repeat(Math.ceil((MAX_FM_REGION_BYTES + 1) / 3))}\n`;
  const cases = [
    `---\nslides: true\n# --- old\n# ![Old](old.png)\n${commentBody}---\n![Photo](photo.png)\n`,
    `---\ntitle: Foo --- bar\n${titleOfBytes(MAX_FM_REGION_BYTES + 1)}image: "![Header](header.png)"\n---\n![Photo](photo.png)\n`,
  ];
  for (const content of cases) {
    const images = slideImageReferences(content);
    expect(images.map((image) => image.href)).toEqual(['photo.png']);
    expect(content.slice(images[0]?.start, images[0]?.end)).toBe('![Photo](photo.png)');
  }
});
