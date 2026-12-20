import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { MathPreview } from './math-preview';

test('renders a display equation as KaTeX HTML on the server', () => {
  const html = renderToStaticMarkup(<MathPreview formula="x = \pm 2" />);

  expect(html).toContain('class="katex-display"');
  expect(html).toContain('class="katex-html"');
  expect(html).toContain('±');
});

test('shows a malformed formula as escaped text', () => {
  const html = renderToStaticMarkup(<MathPreview formula="\frac{<em>abc</em>" />);

  expect(html).toContain('\\frac{&lt;em&gt;abc&lt;/em&gt;');
  expect(html).not.toContain('<em>');
});
