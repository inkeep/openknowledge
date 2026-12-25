import type { ComponentType, SVGProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import ClaudeIcon from './claude.svg?react';
import CodexBrandIcon from './codex-brand.svg?react';
import OkIcon from './ok.svg?react';
import OpenClawIcon from './openclaw.svg?react';

const captures = (markup: string, pattern: RegExp) =>
  [...markup.matchAll(pattern)].map((match) => match[1]);

test.each<[string, ComponentType<SVGProps<SVGSVGElement>>]>([
  ['Claude', ClaudeIcon],
  ['OpenClaw', OpenClawIcon],
  ['Codex', CodexBrandIcon],
  ['OpenKnowledge', OkIcon],
])(
  'two %s icons on one page share no id, and each finds what it refers to in itself',
  (_name, Icon) => {
    const page = renderToStaticMarkup(
      <>
        <Icon />
        <Icon />
      </>,
    );
    const icons = page.split('</svg>').filter((markup) => markup.includes('<svg'));
    expect(icons).toHaveLength(2);
    const ids = icons.map((icon) => captures(icon, /\sid="([^"]+)"/g));
    expect(new Set(ids.flat()).size).toBe(ids.flat().length);
    for (const [index, icon] of icons.entries())
      expect(ids[index]).toEqual(expect.arrayContaining(captures(icon, /url\(#([^)]+)\)/g)));
  },
);

test('the icons that refer to a gradient or a mask of their own still do', () => {
  for (const Icon of [OpenClawIcon, CodexBrandIcon, OkIcon])
    expect(renderToStaticMarkup(<Icon />)).toMatch(/url\(#[^)]+\)/);
});
