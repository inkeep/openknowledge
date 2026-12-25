import type { PropDef } from '@inkeep/openknowledge-core';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getDescriptor } from '../registry/index.ts';
import type { JsxComponentDescriptor } from '../registry/types.ts';
import { getAutoFocusedPropName } from '../utils/editor-strings.ts';
import { PropPanel, persistAdvancedOpenState } from './PropPanel.tsx';

type Values = Readonly<Record<string, unknown>>;

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function panelOf(descriptor: JsxComponentDescriptor, values: Values): string {
  return renderToString(<PropPanel descriptor={descriptor} values={values} onChange={() => {}} />);
}

function openPanel(component: string, values: Values = {}): string {
  persistAdvancedOpenState(component, true);
  return panelOf(getDescriptor(component), values);
}

function fieldsIn(html: string): string[] {
  return [...html.matchAll(/ id="prop-([a-zA-Z]+)"/g)].map(([, name]) => name);
}

function field(html: string, name: string): { tag: string; text: string } {
  const at = html.indexOf(` id="prop-${name}"`);
  if (at === -1) throw new Error(`the panel has no ${name} field`);
  const from = html.lastIndexOf('<', at);
  const tag = html.slice(from, html.indexOf('>', from) + 1);
  const element = tag.slice(1).split(' ')[0];
  const content = html.slice(from + tag.length, html.indexOf(`</${element}>`, from));
  return { tag, text: content.replace(/<svg.*?<\/svg>|<[^>]+>/g, '') };
}

function componentWith(props: PropDef[]): JsxComponentDescriptor {
  return {
    name: 'Picture',
    surface: 'canonical',
    displayName: 'Picture',
    hasChildren: false,
    props,
    serialize: () => ({ type: 'paragraph', children: [] }),
    Component: () => null,
    reactNodePropNames: new Set(),
  };
}

describe('the fields that Properties offers', () => {
  const FILE = 'https://example.com/clip.mp4';

  test.each([
    [
      'an image',
      'img',
      [
        'src',
        'alt',
        'width',
        'height',
        'srcset',
        'sizes',
        'loading',
        'title',
        'decoding',
        'fetchpriority',
        'crossorigin',
        'referrerpolicy',
      ],
    ],
    ['a ![[image]]', 'WikiEmbedImage', ['target', 'alias']],
    ['a ![[video]]', 'WikiEmbedVideo', ['target', 'alias']],
    ['a ![[audio]]', 'WikiEmbedAudio', ['target', 'alias']],
    ['a Mermaid block, which has an editor of its own', 'MermaidFence', []],
  ])('for %s', (_what, component, offered) => {
    expect(fieldsIn(openPanel(component))).toEqual(offered);
  });

  test.each(['img', 'video', 'Embed'])(
    'for %s leave the alignment to its bubble menu',
    (component) => {
      const offered = fieldsIn(openPanel(component, { src: FILE }));
      expect(offered).toContain('src');
      expect(offered).toContain('width');
      expect(offered).not.toContain('align');
    },
  );

  test.each([
    ['YouTube', 'https://www.youtube.com/watch?v=jNQXAC9IVRw', ['preload']],
    ['Vimeo', 'https://vimeo.com/76979871', ['controls', 'playsinline', 'poster', 'preload']],
    [
      'Loom',
      'https://www.loom.com/share/abc123def456ghi789jk',
      ['controls', 'loop', 'playsinline', 'poster', 'preload'],
    ],
  ])('for a %s video leave out what its player cannot do', (_player, src, left) => {
    const forFile = fieldsIn(openPanel('video', { src: FILE }));
    const forPlayer = fieldsIn(openPanel('video', { src }));
    expect(forFile.filter((name) => !forPlayer.includes(name)).sort()).toEqual(left);
  });

  test.each([
    [true, true],
    [false, false],
    [undefined, false],
  ])('for a Callout with collapsible %s, Default Open is offered: %s', (collapsible, offered) => {
    const fields = fieldsIn(openPanel('Callout', { type: 'note', collapsible }));
    expect(fields).toContain('collapsible');
    expect(fields.includes('defaultOpen')).toBe(offered);
  });

  test('for a formula, an icon and a color bring their own editors', () => {
    expect(openPanel('Math')).toContain('data-prop-language="latex"');
    const callout = openPanel('Callout', { type: 'note' });
    expect(callout).toContain('data-icon-picker-trigger');
    expect(openPanel('Accordion')).toContain('data-icon-picker-trigger');
    expect(callout).toContain('data-color-picker-trigger');
    expect(callout).not.toContain('data-color-picker-clear');
    expect(openPanel('Callout', { color: '#F05032' })).toContain('data-color-picker-clear');
  });
});

describe('what a field shows', () => {
  test.each<[string, string, Values, string, string]>([
    ['a missing alignment', 'HtmlAlignBlock', { tag: 'div' }, 'align', 'None'],
    ['an alignment', 'HtmlAlignBlock', { tag: 'div', align: 'center' }, 'align', 'center'],
    ['the loading an image has without one', 'img', { src: 'a.png' }, 'loading', 'lazy'],
    ['the decoding an image has without one', 'img', { src: 'a.png' }, 'decoding', 'auto'],
    ['no crossorigin', 'img', { src: 'a.png' }, 'crossorigin', 'None'],
    ['a loading', 'img', { src: 'a.png', loading: 'eager' }, 'loading', 'eager'],
    ['a preload left to the browser', 'video', { src: 'a.mp4' }, 'preload', 'Default'],
    ['a preload of none', 'audio', { src: 'a.mp3', preload: 'none' }, 'preload', 'none'],
  ])('%s', (_what, component, values, name, shown) => {
    expect(field(openPanel(component, values), name).text).toBe(shown);
  });

  test.each<[string, string, Values, string, boolean]>([
    ['on for a Callout that opens', 'Callout', { collapsible: true }, 'defaultOpen', true],
    [
      'off for a Callout that starts closed',
      'Callout',
      { collapsible: true, defaultOpen: false },
      'defaultOpen',
      false,
    ],
    ['on for a video with controls', 'video', { src: 'a.mp4' }, 'controls', true],
    ['on for an audio with controls', 'audio', { src: 'a.mp3' }, 'controls', true],
  ])('a switch %s, as it renders', (_what, component, values, name, on) => {
    expect(field(openPanel(component, values), name).tag.includes(' checked=""')).toBe(on);
  });

  test.each<[string, string, Values, string, string]>([
    ['a numeric text as its digits', 'Callout', { title: 2024 }, 'title', '2024'],
    ['a numeric address as its text', 'img', { src: 42 }, 'src', '42'],
    ['a valueless address as empty', 'img', { src: true }, 'src', ''],
  ])('%s', (_what, component, values, name, shown) => {
    expect(field(openPanel(component, values), name).tag).toContain(` value="${shown}"`);
  });
});

describe('what a field says about its value', () => {
  test.each<[string, string, string, string]>([
    ['video', 'src', 'https://example.com/page.html', 'Unsupported extension .html'],
    ['video', 'src', 'data:video/mp4;base64,AAAA', 'Data URIs are not supported'],
    ['video', 'poster', 'https://www.youtube.com/watch?v=abc', 'not direct image files'],
    ['img', 'src', 'https://www.youtube.com/watch?v=abc', 'YouTube'],
    ['audio', 'src', 'https://www.youtube.com/watch?v=abc', 'YouTube'],
  ])('%s %s %s is refused', (component, name, value, message) => {
    const html = openPanel(component, { [name]: value });
    expect(field(html, name).tag).toContain(' aria-invalid="true"');
    expect(field(html, name).tag).toContain(`aria-describedby="prop-${name}-error"`);
    expect(html).toMatch(new RegExp(`id="prop-${name}-error"[^>]*aria-live="polite"`));
    expect(html.slice(html.indexOf(`id="prop-${name}-error"`))).toContain(message);
  });

  test.each([
    'https://example.com/clip.mp4',
    'https://cdn.example.com/media/signed-abc123',
    'https://www.youtube.com/watch?v=rekaSOwGMu0',
    'https://vimeo.com/76979871',
    'https://www.loom.com/share/abc123def456ghi789jk',
    '',
  ])('a video takes %j', (src) => {
    const { tag } = field(openPanel('video', { src }), 'src');
    expect(tag).not.toContain(' aria-invalid=');
    expect(tag).not.toContain(' aria-describedby=');
  });
});

describe('the Advanced section', () => {
  const PICTURE = componentWith([
    { name: 'src', type: 'string', required: true },
    {
      name: 'loading',
      type: 'enum',
      enumValues: ['eager', 'lazy'],
      defaultValue: 'lazy',
      advanced: true,
      required: false,
    },
    { name: 'srcset', type: 'string', advanced: true, required: false },
  ]);

  test('is left out for a component without advanced properties', () => {
    const html = panelOf(componentWith([{ name: 'src', type: 'string', required: true }]), {});
    expect(html).not.toContain('Advanced');
  });

  test.each<[Values, number | null]>([
    [{}, null],
    [{ loading: 'lazy', srcset: undefined }, null],
    [{ loading: 'eager', srcset: '' }, 2],
  ])('counts what %j sets away from the defaults', (values, count) => {
    const badge = /data-prop-panel-advanced-count=""[^>]*>(\d+)</.exec(panelOf(PICTURE, values));
    expect(badge === null ? null : Number(badge[1])).toBe(count);
  });

  test('stays as it was left for each kind of component', () => {
    const other = { ...PICTURE, name: 'Other' };
    expect(fieldsIn(panelOf(PICTURE, {}))).toEqual(['src']);
    persistAdvancedOpenState('Picture', true);
    expect(fieldsIn(panelOf(PICTURE, {}))).toEqual(['src', 'loading', 'srcset']);
    expect(fieldsIn(panelOf(other, {}))).toEqual(['src']);
    persistAdvancedOpenState('Picture', false);
    expect(fieldsIn(panelOf(PICTURE, {}))).toEqual(['src']);
  });
});

test('the first text field marked for it, outside Advanced, takes the focus', () => {
  const field = (name: string, extra: object): PropDef => ({
    name,
    type: 'string',
    required: false,
    ...extra,
  });
  expect(
    getAutoFocusedPropName([
      field('internal', { autoFocus: true, hidden: true }),
      field('srcset', { autoFocus: true, advanced: true }),
      field('alt', {}),
      field('src', { autoFocus: true }),
      field('title', { autoFocus: true }),
    ]),
  ).toBe('src');
  expect(getAutoFocusedPropName([field('alt', {})])).toBeNull();
  const html = panelOf(componentWith([field('alt', {}), field('src', { autoFocus: true })]), {});
  const [marked, ...others] = html.match(/<input[^>]* data-prop-autofocus=""[^>]*>/g) ?? [];
  expect(others).toEqual([]);
  expect(marked).toMatch(/ autofocus=""/i);
});
