import {
  File,
  FileText,
  Film,
  FolderOpen,
  Image,
  ImageIcon,
  type LucideIcon,
  Volume2,
  X,
} from 'lucide-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { lucideIconToSvgString } from './lucide-svg.ts';

function lucideInnerBody(Icon: LucideIcon): string {
  const markup = renderToStaticMarkup(createElement(Icon));
  const inner = markup.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');
  return inner.replace(/><\/(path|rect|circle|line|polyline|polygon)>/g, '/>');
}

const CURATED: ReadonlyArray<[string, LucideIcon]> = [
  ['FolderOpen', FolderOpen],
  ['FileText', FileText],
  ['Image', Image],
  ['ImageIcon', ImageIcon],
  ['File', File],
  ['Film', Film],
  ['Volume2', Volume2],
  ['X', X],
];

describe('lucideIconToSvgString', () => {
  test.each(CURATED)('%s is drawn as the icon library draws it', (_name, Icon) => {
    const body = lucideInnerBody(Icon);
    expect(body.length).toBeGreaterThan(0);
    expect(lucideIconToSvgString(Icon)).toContain(body);
  });

  test('an icon it does not hold is drawn as a document', () => {
    const unmapped = (() => null) as unknown as LucideIcon;
    expect(lucideIconToSvgString(unmapped)).toBe(lucideIconToSvgString(FileText));
  });
});
