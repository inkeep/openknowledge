import { builtInComponents, sharedExtensions } from '@inkeep/openknowledge-core';
import { jsxAttributeValue } from '@inkeep/openknowledge-core/registry';
import type { Editor } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { mdManager as serverMarkdown } from '../../../../server/src/md-manager.ts';
import { headlessEditor } from '../headless-editor.test-helper';
import type { JsxComponentDescriptor } from '../registry/types.ts';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import { effectiveWikiEmbedSrc } from '../wiki-embed-target.ts';
import {
  attrsWithChangedProp,
  attrsWithSavedSource,
  getElementJsxAttrs,
  stableHash,
} from './JsxComponentView.tsx';
import { extractPrimitiveProps } from './jsx-render-contract.ts';
import { SourceDirtyObserver } from './source-dirty-observer';

function descriptorWith(
  ...reactNodeNames: string[]
): Pick<JsxComponentDescriptor, 'props' | 'reactNodePropNames'> {
  return { props: [], reactNodePropNames: new Set(reactNodeNames) };
}

describe('extractPrimitiveProps', () => {
  test('gives a component every prop it was written with, declared or not, but not its content', () => {
    const items = [{ title: 'Intro', url: '#intro', depth: 1 }];
    const props = { title: 'Hi', external: true, items };
    expect(
      extractPrimitiveProps({ props: { ...props, children: 'body' } }, descriptorWith('children')),
    ).toEqual(props);
    expect(extractPrimitiveProps({}, descriptorWith())).toEqual({});
  });

  test('sanitizes them, at any depth and under an older spelling', () => {
    const result = extractPrimitiveProps(
      {
        props: {
          onClick: 'alert(1)',
          items: [{ title: 'bad', url: 'javascript:alert(1)' }],
          destination: 'javascript:alert(1)',
        },
      },
      {
        props: [{ name: 'href', type: 'string', required: false, legacyNames: ['destination'] }],
        reactNodePropNames: new Set(),
      },
    );
    expect(result).toEqual({ items: [{ title: 'bad', url: '#' }], href: '#' });
  });

  test('reads a prop written under its older spelling as the current name', () => {
    const result = extractPrimitiveProps(
      { props: { src: 'pricing', anchor: 'plans' } },
      { props: componentMeta('Mirror').props, reactNodePropNames: new Set() },
    );
    expect(result).toEqual({ src: 'pricing', name: 'plans' });
  });
});

function componentMeta(componentName: string) {
  const meta = builtInComponents.find((component) => component.name === componentName);
  if (!meta) throw new Error(`no built-in component named ${componentName}`);
  return meta;
}

function authoredElement(componentName: string, authored: Record<string, string>) {
  const attrs = getElementJsxAttrs({
    kind: 'element',
    componentName,
    attributes: Object.entries(authored).map(([name, value]) => ({
      type: 'mdxJsxAttribute',
      name,
      value,
    })),
    props: { ...authored },
    sourceRaw: '',
    sourceDirty: false,
  });
  if (!attrs) throw new Error('expected element attrs');
  return attrs;
}

function elementWithExpressions(
  componentName: string,
  authored: Record<string, string>,
  expressions: Record<string, string>,
) {
  const attrs = getElementJsxAttrs({
    kind: 'element',
    componentName,
    attributes: [
      ...Object.entries(authored).map(([name, value]) => ({
        type: 'mdxJsxAttribute',
        name,
        value,
      })),
      ...Object.entries(expressions).map(([name, value]) => ({
        type: 'mdxJsxAttribute',
        name,
        value: { type: 'mdxJsxAttributeValueExpression', value },
      })),
    ],
    props: {
      ...authored,
      ...Object.fromEntries(
        Object.entries(expressions).map(([name, value]) => [name, jsxAttributeValue({ value })]),
      ),
    },
    sourceRaw: '',
    sourceDirty: false,
  });
  if (!attrs) throw new Error('expected element attrs');
  return attrs;
}

function serializedAttributes(componentName: string, attrs: Record<string, unknown>) {
  const out = componentMeta(componentName).serialize(
    { attrs } as never,
    {
      all: () => [],
    } as never,
  ) as unknown as { attributes: Array<{ name: string; value: unknown }> };
  return out.attributes.map((attribute) => [attribute.name, attribute.value]);
}

describe('attrsWithChangedProp', () => {
  test.each(['Say "hi" & {x} <b>q</b>', '&amp;', 'R&D }', 'if (a && b) {'])(
    'customizing a Markdown callout keeps the title %s when read back',
    (title) => {
      const manager = getSharedMarkdownManager();
      const doc = manager.parse(`> [!TIP] ${title}\n> Text\n`);
      const callout = doc.content?.[0];
      const attrs = getElementJsxAttrs(callout?.attrs ?? {});
      if (!callout || !attrs) throw new Error('Expected a callout');
      expect(attrs.props.title).toBe(title);
      callout.attrs = attrsWithChangedProp(
        attrs,
        componentMeta('GFMCallout'),
        'icon',
        'lucide:Zap',
      );
      const saved = manager.serialize(doc);
      expect(saved).toContain('<Callout ');
      expect(manager.parse(saved).content?.[0]?.attrs?.props.title, saved).toBe(title);
      expect(serverMarkdown.parse(saved).content?.[0]?.attrs?.props.title, saved).toBe(title);
      const edited = manager.parse('<Callout type="tip" icon="lucide:Zap">\n  Text\n</Callout>\n');
      const tagged = edited.content?.[0];
      const original = getElementJsxAttrs(tagged?.attrs ?? {});
      if (!tagged || !original) throw new Error('Expected a JSX callout');
      tagged.attrs = attrsWithChangedProp(original, componentMeta('Callout'), 'title', title);
      const changed = manager.serialize(edited);
      expect(manager.parse(changed).content?.[0]?.attrs?.props.title, changed).toBe(title);
    },
  );

  test.each([
    ['a callout whose folding is turned off', '> [!TIP]- Tides\n> Text\n', 'collapsible', false],
    ['a callout whose folding is turned on', '> [!TIP] Tides\n> Text\n', 'collapsible', true],
    ['a picture whose description is taken off', '![Otter](otter.png)\n', 'alt', undefined],
  ])('%s keeps the settings that its saved page reads back', (_, source, propName, value) => {
    const manager = getSharedMarkdownManager();
    const doc = manager.parse(source);
    const block = doc.content?.[0];
    const attrs = getElementJsxAttrs(block?.attrs ?? {});
    if (!block || !attrs) throw new Error('Expected a block with settings');
    block.attrs = attrsWithChangedProp(attrs, componentMeta(attrs.componentName), propName, value);
    const saved = manager.serialize(doc);
    expect(saved).not.toBe(source);
    expect(manager.parse(saved).content?.[0]?.attrs?.props).toEqual(block.attrs.props);
  });

  test('editing the name of a Mirror written with `anchor` writes `name` and drops `anchor`', () => {
    const next = attrsWithChangedProp(
      authoredElement('Mirror', { src: 'pricing', anchor: 'plans' }),
      componentMeta('Mirror'),
      'name',
      'faq',
    );
    expect(next.sourceDirty).toBe(true);
    expect(serializedAttributes('Mirror', next)).toEqual([
      ['src', 'pricing'],
      ['name', 'faq'],
    ]);
  });

  test('editing the name of a MirrorSource written with `id` writes `name` and drops `id`', () => {
    const next = attrsWithChangedProp(
      authoredElement('MirrorSource', { id: 'plans' }),
      componentMeta('MirrorSource'),
      'name',
      'plans',
    );
    expect(serializedAttributes('MirrorSource', next)).toEqual([['name', 'plans']]);
  });

  test('editing another prop keeps an older spelling as authored', () => {
    const next = attrsWithChangedProp(
      authoredElement('Mirror', { src: 'pricing', anchor: 'plans' }),
      componentMeta('Mirror'),
      'src',
      'billing',
    );
    expect(serializedAttributes('Mirror', next)).toEqual([
      ['src', 'billing'],
      ['anchor', 'plans'],
    ]);
  });

  test('clearing a prop removes its attribute', () => {
    const next = attrsWithChangedProp(
      authoredElement('Callout', { type: 'note', title: 'Heads up' }),
      componentMeta('Callout'),
      'title',
      undefined,
    );
    expect(serializedAttributes('Callout', next)).toEqual([['type', 'note']]);
    expect(next.props).toEqual({ type: 'note' });
    expect(next.sourceDirty).toBe(true);
  });

  test('an edit equal to the text of an expression the prop was written with saves as text', () => {
    const next = attrsWithChangedProp(
      elementWithExpressions('Callout', { type: 'note' }, { title: 'caption' }),
      componentMeta('Callout'),
      'title',
      'caption',
    );
    expect(serializedAttributes('Callout', next)).toEqual([
      ['type', 'note'],
      ['title', 'caption'],
    ]);
  });

  test('editing another prop keeps an expression the edit did not touch as written', () => {
    const next = attrsWithChangedProp(
      elementWithExpressions('Callout', { type: 'note' }, { title: 'caption' }),
      componentMeta('Callout'),
      'type',
      'warning',
    );
    expect(serializedAttributes('Callout', next)).toEqual([
      ['type', 'warning'],
      ['title', { type: 'mdxJsxAttributeValueExpression', value: 'caption' }],
    ]);
  });

  test('choosing another file for a ![[file]] links that file and keeps its display name', () => {
    const manager = getSharedMarkdownManager();
    const [embed] = manager.parse('![[first.csv|Numbers]]\n').content ?? [];
    const attrs = getElementJsxAttrs(embed?.attrs ?? {});
    if (embed === undefined || attrs === null) throw new Error('expected a file embed');
    const next = attrsWithChangedProp(
      attrs,
      componentMeta('WikiEmbedFile'),
      'target',
      'second.csv',
    );
    expect(manager.serialize({ type: 'doc', content: [{ ...embed, attrs: next }] })).toBe(
      '![[second.csv|Numbers]]\n',
    );
    expect(effectiveWikiEmbedSrc('WikiEmbedFile', next.props, 'page', null)).toBe('/second.csv');
  });

  test('choosing another file for a picture written as a tag keeps its own description', () => {
    const [embed] =
      getSharedMarkdownManager().parse('<WikiEmbedImage src="/a.png" alt="A hill" />\n').content ??
      [];
    const attrs = getElementJsxAttrs(embed?.attrs ?? {});
    if (attrs === null) throw new Error('expected a picture tag');
    const next = attrsWithChangedProp(attrs, componentMeta('WikiEmbedImage'), 'target', 'b.png');
    const picture = componentMeta('WikiEmbedImage');
    if (picture.surface !== 'compat') throw new Error('expected a compat component');
    expect(picture.translateProps(next.props)).toEqual({ src: '/b.png', alt: 'A hill' });
  });

  test('an image keeps the URL it was authored with until its src changes', () => {
    const authored = authoredElement('CommonMarkImage', { src: '/notes/chart.png', alt: 'Chart' });
    const edited = (propName: string, value: string) =>
      attrsWithChangedProp(
        { ...authored, props: { ...authored.props, sourceUrl: 'chart.png' } },
        componentMeta('CommonMarkImage'),
        propName,
        value,
      ).props;
    expect(edited('src', '/notes/chart.png')).toHaveProperty('sourceUrl', 'chart.png');
    expect(edited('alt', 'A chart')).toHaveProperty('sourceUrl', 'chart.png');
    expect(edited('src', 'other.png')).toEqual({ src: 'other.png', alt: 'Chart' });
  });
});

test('stableHash tells values apart by content, not by the order of their keys', () => {
  expect(stableHash({ x: { b: 1, a: 2 }, y: [1] })).toBe(stableHash({ y: [1], x: { a: 2, b: 1 } }));
  const distinct = [{}, [], null, undefined, 42, '42', true, [1, 2], [2, 1], { a: 1 }];
  expect(new Set(distinct.map(stableHash)).size).toBe(distinct.length);
});

describe('attrsWithSavedSource', () => {
  test('a source save that changes nothing leaves the node as it was, so an expression stays written as one', () => {
    const math = elementWithExpressions('Math', {}, { formula: 'x' });
    expect(attrsWithSavedSource(math, 'formula', 'x')).toBeNull();
    expect(serializedAttributes('Math', math)).toEqual([
      ['formula', { type: 'mdxJsxAttributeValueExpression', value: 'x' }],
    ]);
  });

  test('a source save that keeps the blank draft a non-text formula opens with leaves the node as it was', () => {
    const math = elementWithExpressions('Math', {}, { formula: '0' });
    expect(attrsWithSavedSource(math, 'formula', '')).toBeNull();
    expect(serializedAttributes('Math', math)).toEqual([
      ['formula', { type: 'mdxJsxAttributeValueExpression', value: '0' }],
    ]);
  });

  test('a source save that changes the value and then changes it back saves the text, not the expression', () => {
    const changed = attrsWithSavedSource(
      elementWithExpressions('Math', {}, { formula: 'x' }),
      'formula',
      'y',
    );
    if (!changed) throw new Error('expected the first save to change the node');
    const changedBack = attrsWithSavedSource(changed, 'formula', 'x');
    if (!changedBack) throw new Error('expected the second save to change the node');
    expect(serializedAttributes('Math', changedBack)).toEqual([['formula', 'x']]);
  });
});

describe('JsxComponentView setNodeMarkup attribute builders', () => {
  const elementAttrs = {
    componentName: 'Card',
    kind: 'element' as const,
    attributes: [
      { type: 'mdxJsxAttribute', name: 'title', value: 'Hi' },
      { type: 'mdxJsxAttribute', name: 'tone', value: 'warm' },
    ],
    props: { title: 'Hi', tone: 'warm' },
    sourceRaw: '<Card title="Hi" tone="warm" />',
    sourceDirty: false,
    futureAttr: 'kept',
  };
  const cardDescriptor: Pick<JsxComponentDescriptor, 'props'> = { props: [] };
  const expressionAttrs = { componentName: '', kind: 'expression', props: {}, sourceRaw: '{x}' };

  test('a source save sets the edited prop and its attribute, marks the node dirty and keeps every other attr', () => {
    expect(attrsWithSavedSource(elementAttrs, 'title', 'Bye')).toEqual({
      ...elementAttrs,
      attributes: [
        { type: 'mdxJsxAttribute', name: 'title', value: 'Bye' },
        { type: 'mdxJsxAttribute', name: 'tone', value: 'warm' },
      ],
      props: { title: 'Bye', tone: 'warm' },
      sourceDirty: true,
    });
  });

  test('a prop change sets the prop and its attribute in place and keeps unknown attrs', () => {
    expect(attrsWithChangedProp(elementAttrs, cardDescriptor, 'tone', 'cool')).toEqual({
      ...elementAttrs,
      attributes: [
        { type: 'mdxJsxAttribute', name: 'title', value: 'Hi' },
        { type: 'mdxJsxAttribute', name: 'tone', value: 'cool' },
      ],
      props: { title: 'Hi', tone: 'cool' },
      sourceDirty: true,
    });
  });

  test('an expression-kind node yields no element attrs, so no source save or prop change reaches it', () => {
    expect(attrsWithSavedSource(expressionAttrs, 'title', 'Bye')).toBeNull();
    expect(getElementJsxAttrs(expressionAttrs)).toBeNull();
  });
});

describe('what a page saves after one component on it was edited', () => {
  function openPage(source: string): Editor {
    const editor = headlessEditor({
      content: serverMarkdown.parseWithFallback(source),
      extensions: [...sharedExtensions, SourceDirtyObserver],
    });
    expect(saved(editor)).toBe(source);
    return editor;
  }

  function saved(editor: Editor): string {
    return serverMarkdown.serialize(editor.getJSON());
  }

  interface OpenComponent {
    readonly pos: number;
    readonly attrs: Record<string, unknown>;
  }

  function firstComponent(editor: Editor): OpenComponent {
    let found: OpenComponent | undefined;
    editor.state.doc.descendants((node, pos) => {
      if (!found && node.type.name === 'jsxComponent') found = { pos, attrs: node.attrs };
      return !found;
    });
    return found ?? expect.unreachable('the page has no component');
  }

  function editProp(editor: Editor, propName: string, value: unknown): void {
    const { pos, attrs } = firstComponent(editor);
    const element = getElementJsxAttrs(attrs) ?? expect.unreachable('not an element');
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(
        pos,
        null,
        attrsWithChangedProp(
          element,
          componentMeta(String(element.componentName)),
          propName,
          value,
        ),
      ),
    );
  }

  function saveSource(editor: Editor, propName: string, value: string): void {
    const { pos, attrs } = firstComponent(editor);
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(pos, null, attrsWithSavedSource(attrs, propName, value)),
    );
  }

  test.each([
    [
      'at the top level',
      '# Notes\n\n<Callout type="note">\nFirst line.\n\nSecond line.\n</Callout>',
    ],
    ['with an image', '<Callout type="note">\nSee this:\n\n![](img.png)\n</Callout>'],
    ['with an inline image', '<Callout type="note">\nSee ![](img.png) here.\n</Callout>'],
    ['in a list item', '- Item\n\n  <Callout type="note">\n  First line.\n  </Callout>'],
    ['in a blockquote', '> <Callout type="note">\n> First line.\n> </Callout>'],
    ['with a quoted ">"', '<Callout type="note" title="a > b">\nFirst line.\n</Callout>'],
    [
      'that holds an unknown component',
      '<Callout type="note">\nFirst line.\n\n<UnknownWidget foo="bar" />\n</Callout>',
    ],
    [
      'that holds another Callout',
      '<Callout type="note">\nOuter.\n\n<Callout type="tip">\nInner.\n</Callout>\n</Callout>',
    ],
  ])('a property edit on a Callout %s changes only its opening tag, and back', (_where, block) => {
    const source = `${block}\n\nAfter.\n`;
    const editor = openPage(source);

    editProp(editor, 'type', 'warning');
    expect(saved(editor)).toBe(source.replace('type="note"', 'type="warning"'));

    editProp(editor, 'type', 'note');
    expect(saved(editor)).toBe(source);
  });

  test.each(['width={200}', 'width="200"'])(
    'a new size for a picture written with %s is saved as HTML reads it, and other edits leave it',
    (size) => {
      const source = `<img src="shot.png" alt="Shot" ${size} />\n\nAfter.\n`;
      const editor = openPage(source);

      editProp(editor, 'alt', 'A shot');
      expect(saved(editor)).toBe(source.replace('alt="Shot"', 'alt="A shot"'));

      editProp(editor, 'width', 180);
      expect(saved(editor)).toBe('<img src="shot.png" alt="A shot" width="180" />\n\nAfter.\n');
    },
  );

  test("quotes in a picture's description are saved as HTML reads them", () => {
    const editor = openPage('<img src="shot.png" alt="Shot" width="200" />\n\nAfter.\n');

    editProp(editor, 'alt', 'Status: "Ready"');
    const written = `<img src="shot.png" alt='Status: "Ready"' width="200" />\n\nAfter.\n`;
    expect(saved(editor)).toBe(written);

    editProp(editor, 'width', 180);
    expect(saved(editor)).toBe(written.replace('200', '180'));
  });

  test('a property edit keeps text typed into the body before it', () => {
    const editor = openPage('<Callout type="note">\nFirst line.\n</Callout>\n\nAfter.\n');
    const { pos } = firstComponent(editor);
    editor.view.dispatch(editor.state.tr.insertText(' Added.', pos + 2 + 'First line.'.length));

    editProp(editor, 'type', 'warning');

    expect(saved(editor)).toContain('type="warning"');
    expect(saved(editor)).toContain('First line. Added.');
  });

  test('a property edit on a Math block keeps an attribute that Math does not declare', () => {
    const editor = openPage('<Math formula="E = mc^2" language="latex" />\n\nAfter.\n');

    editProp(editor, 'id', 'eq-1');

    expect(saved(editor)).toBe(
      '<Math formula="E = mc^2" language="latex" id="eq-1" />\n\nAfter.\n',
    );
  });

  test('a property edit on an old Toggle tag saves it as an Accordion and leaves the next Toggle', () => {
    const next = '<Toggle title="Notes">\n\nRead the notes.\n\n</Toggle>\n';
    const editor = openPage(`<Toggle title="Setup">\n\nInstall the CLI.\n\n</Toggle>\n\n${next}`);

    editProp(editor, 'title', 'Install');

    expect(saved(editor)).toBe(
      `<Accordion title="Install">\n\nInstall the CLI.\n\n</Accordion>\n\n${next}`,
    );
  });

  const DIAGRAM = 'graph LR\n  A-->C';
  test.each([
    {
      block: 'a Mermaid fence with a title',
      source: '```mermaid title="Release flow"\ngraph LR\n  A-->B\n```\n',
      edit: { propName: 'chart', value: DIAGRAM },
      expected: `\`\`\`mermaid title="Release flow"\n${DIAGRAM}\n\`\`\`\n`,
    },
    {
      block: 'a Mermaid fence with backticks in its text',
      source: '~~~mermaid title=`flow`\ngraph LR\n  A-->B\n~~~\n',
      edit: { propName: 'chart', value: DIAGRAM },
      expected: `~~~mermaid title=\`flow\`\n${DIAGRAM}\n~~~\n`,
    },
    {
      block: 'a hand-written Mermaid tag with a line break in its text',
      source: '<MermaidFence chart="graph LR; A-->B" meta="Release\u00a0\nflow" />\n',
      edit: { propName: 'chart', value: DIAGRAM },
      expected: `\`\`\`mermaid Release\u00a0 flow\n${DIAGRAM}\n\`\`\`\n`,
    },
    {
      block: 'a hand-written Mermaid tag with escaped line breaks in its text',
      source: '<MermaidFence chart="graph LR; A-->B" meta={"Release\u00a0\\r\\nflow\\rplan"} />\n',
      edit: { propName: 'chart', value: DIAGRAM },
      expected: `\`\`\`mermaid Release\u00a0 flow plan\n${DIAGRAM}\n\`\`\`\n`,
    },
    {
      block: 'a math fence with a title',
      source: '```math title="Energy"\nE = mc^2\n```\n',
      edit: { propName: 'formula', value: 'E = h\\nu' },
      expected: '```math title="Energy"\nE = h\\nu\n```\n',
    },
  ])('a source edit on $block keeps the text after its language', ({ source, edit, expected }) => {
    const editor = openPage(`Before\n\n${source}`);

    saveSource(editor, edit.propName, edit.value);

    expect(saved(editor)).toBe(`Before\n\n${expected}`);
  });
});
