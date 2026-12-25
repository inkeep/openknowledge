import { renderToString } from 'react-dom/server';
import { expect, test } from 'vitest';
import { MathView } from './Math.tsx';

test('an equation shows its source and keeps its anchor while KaTeX loads', () => {
  const html = renderToString(<MathView formula="E = mc^2" id="energy" />);
  expect(html).toContain('E = mc^2');
  expect(html).toContain('id="energy"');
});

test('an equation with nothing written yet keeps its place and its anchor', () => {
  // @ts-expect-error -- Markdown can leave out the required formula.
  for (const html of [<MathView key="a" formula="" id="eq" />, <MathView key="b" id="eq" />].map(
    (equation) => renderToString(equation),
  )) {
    expect(html).toContain('math-placeholder');
    expect(html).toContain('id="eq"');
  }
});
