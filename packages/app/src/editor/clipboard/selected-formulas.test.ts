import { htmlToMdast, mdastToMarkdown } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import katex from 'katex';
import { expect, test } from 'vitest';

const SYMBOLS =
  '\\alpha\\beta\\gamma\\delta\\epsilon\\varepsilon\\zeta\\eta\\theta\\vartheta\\iota\\kappa\\lambda\\mu\\nu\\xi\\pi\\rho\\varrho\\sigma\\tau\\upsilon\\phi\\varphi\\chi\\psi\\omega\\Gamma\\Delta\\Theta\\Lambda\\Xi\\Pi\\Sigma\\Upsilon\\Phi\\Psi\\Omega\\partial\\nabla\\infty\\ell\\hbar\\emptyset\\forall\\exists\\neg\\angle\\top\\prime\\ldots\\cdots\\vdots\\ddots';
const OPERATORS =
  'a\\pm\\mp\\times\\div\\cdot\\circ\\star\\bullet\\oplus\\otimes\\odot\\cap\\cup\\wedge\\vee\\setminus\\le\\ge\\ne\\equiv\\approx\\sim\\simeq\\cong\\propto\\ll\\gg\\in\\notin\\ni\\subset\\subseteq\\supset\\supseteq\\perp\\to\\leftarrow\\leftrightarrow\\Rightarrow\\Leftarrow\\Leftrightarrow\\longrightarrow\\Longrightarrow\\Longleftrightarrow\\mapsto\\uparrow\\downarrow\\therefore\\because\\coprod\\iint\\iiint\\oint\\bigcup\\bigcap\\bigvee\\bigwedge\\bigoplus\\bigotimes';

const formulas = [
  'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
  '\\sqrt[3]{x + 1} + {x_1}^2 + x_{ij}^{n+1}',
  "f'(x) + g''_n + x^{\\prime}",
  '\\sum_{i=1}^{n} i + \\int_0^{\\infty} e^{-x^2}\\,dx + \\prod_k k',
  '\\sum\\limits_i i + \\sum\\nolimits_i i + \\int\\limits_0^1 x',
  '\\lim_{x \\to 0} \\frac{\\sin x}{x} + \\max_x f + \\log_2 n',
  '\\operatorname{softmax}(x) + \\operatorname*{arg\\,max}_{\\theta} f',
  '\\left( \\frac{a}{b} \\right)^2 + \\left[ x \\middle| y \\right) + \\left. x \\right|_0',
  '(a) + [b] + \\{c\\} + |d| + \\|e\\| + \\lfloor f \\rfloor + \\lceil g \\rceil + \\langle h, i \\rangle',
  '\\big( a \\Big) + \\bigg[ b \\Bigg]',
  '\\binom{n}{k} + \\genfrac{}{}{0pt}{}{a}{b}',
  '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix} + \\begin{Vmatrix} a \\end{Vmatrix} + \\begin{matrix} a \\end{matrix}',
  'f(x) = \\begin{cases} x^2 & \\text{if } x \\ge 0 \\\\ -x & \\text{otherwise} \\end{cases}',
  '\\begin{aligned} a &= b + \\frac{c}{d} \\\\ &= e \\end{aligned}',
  '\\begin{array}{l|c} a & b \\\\ \\hline c & d \\end{array}',
  '\\left[ \\begin{array}{cc|c} 1 & 2 & 3 \\\\ 4 & 5 & 6 \\end{array} \\right]',
  '\\underset{x \\quad y}{A} + \\stackrel{a \\quad b}{=}',
  'X \\not\\perp Y + a \\not\\propto b + \\not a',
  '\\hat{x} + \\bar{x} + \\vec{x} + \\dot{x} + \\ddot{x} + \\tilde{x}',
  '\\widehat{AB} + \\overline{AB} + \\underline{AB} + \\overrightarrow{AB} + \\widetilde{AB}',
  '\\underbrace{a + b}_{\\text{two}} + \\overbrace{c}^{d}',
  '\\overset{!}{=} + \\underset{x}{y} + A \\xrightarrow{f} B \\xrightarrow[g]{h} C',
  '\\boxed{x = 3} + \\cancel{y} + \\phantom{z} + \\textcolor{red}{x}',
  '\\mathbb{R}^n + \\mathbf{Ab} + \\mathcal{L} + \\mathfrak{g} + \\mathrm{d}x + \\mathtt{t1} + \\boldsymbol{\\beta}',
  '\\text{a b} + \\textbf{c} + \\textit{d} + \\text{50\\% \\& \\$5 \\#1 a\\_b \\{c\\}}',
  'a\\,b\\:c\\;d\\!e\\quad f\\qquad g~h\\hspace{3em}i',
  '5\\% + \\$5 + 1{,}000 + 3.14 + 5! + a \\bmod b + x \\mid y + a \\parallel b',
  '\\mathbf{A}\\mathbf{B}^2 + \\mathrm{C}\\mathrm{H}_4',
  '\\sqrt[{\\sqrt[3]{n}}]{x} + A \\xrightarrow[{[0,1]}]{f} B',
  '\\left\\Uparrow a \\right\\Downarrow + \\left\\uparrow b \\right\\downarrow + \\left\\updownarrow c \\right\\Updownarrow',
  SYMBOLS,
  OPERATORS,
];

const draw = (tex: string, isBlock: boolean, output: 'htmlAndMathml' | 'mathml') =>
  katex
    .renderToString(tex, { output, displayMode: isBlock, strict: 'ignore' })
    .replace(/<annotation[\s\S]*<\/annotation>/, '');

test.each([
  ...formulas.flatMap((formula) => [
    { formula, isBlock: true },
    { formula, isBlock: false },
  ]),
  { formula: '\\dfrac{a}{b}', isBlock: false },
  { formula: '\\tfrac{a}{b}', isBlock: true },
  { formula: '{\\displaystyle \\sum_i i}', isBlock: false },
  { formula: 'E = mc^2 \\tag{1.2}', isBlock: true },
])(
  'a formula that somebody selects on a web page arrives as the same formula: $formula, block $isBlock',
  ({ formula, isBlock }) => {
    const page = htmlToMdast(`<p>${draw(formula, isBlock, 'htmlAndMathml')}</p>`);
    const [block] = page.children;
    const [copied, ...others] = block?.type === 'paragraph' ? block.children : page.children;
    expect(copied).toMatchObject({ type: isBlock ? 'math' : 'inlineMath' });
    expect(others).toEqual([]);
    const tex = copied && 'value' in copied ? copied.value : '';
    expect(draw(tex, isBlock, 'mathml')).toBe(draw(formula, isBlock, 'mathml'));
  },
);

test.each([
  ['a fraction without its second part', '<mfrac><mi>a</mi></mfrac>', 'a'],
  ['a root without its second part', '<mroot><mi>a</mi></mroot>', 'a'],
  ['a letter without its power', '<msup><mi>a</mi></msup>', 'a'],
  ['a letter with a part behind its power', '<msup><mi>a</mi><mi>b</mi><mi>c</mi></msup>', 'abc'],
])('a formula with %s keeps its letters', (_part, html, letters) => {
  const page = htmlToMdast(`<p>We know <math><mi>x</mi><mo>=</mo>${html}</math></p>`);

  expect(page.children).toMatchObject([
    { type: 'paragraph', children: [{ type: 'text', value: `We know x=${letters}` }] },
  ]);
});

test('a numbered formula from a cell of a table is one that can be drawn in a line', () => {
  const page = htmlToMdast(
    `<table><tr><td>${draw('E = mc^2 \\tag{1.2}', true, 'htmlAndMathml')}</td></tr></table>`,
  );

  const [, cell] = /^\| \$(.*)\$ \|/m.exec(mdastToMarkdown(page)) ?? [];
  expect(draw(cell ?? '', false, 'mathml')).toBe(
    draw('E = mc^2 \\qquad \\text{(1.2)}', false, 'mathml'),
  );
});

const numbered = 'x \\qquad \\text{(1)}';

test.each([
  ['x \\tag {1}', numbered],
  ['x \\tag{1}', numbered],
  ['x \\tag * {1}', 'x \\qquad \\text{1}'],
  ['\\begin{matrix} a \\\\tag{2} \\end{matrix}', '\\begin{matrix} a \\\\ tag{2} \\end{matrix}'],
  ['\\begin{align*}a&=b\\\\c&=d\\end{align*}', '\\begin{aligned}a&=b\\\\c&=d\\end{aligned}'],
  ['\\begin{alignat}{2}a&=b\\end{alignat}', '\\begin{alignedat}{2}a&=b\\end{alignedat}'],
  ['\\begin{gather}a\\\\b\\end{gather}', '\\begin{gathered}a\\\\b\\end{gathered}'],
  [
    '\\begin{equation}\\begin{split}a&=b\\end{split}\\end{equation}',
    '\\begin{gathered}\\begin{aligned}a&=b\\end{aligned}\\end{gathered}',
  ],
])('a formula from a cell of a table can be drawn in a line: %s', (source, inLine) => {
  const page = htmlToMdast(
    `<table><tr><td><math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">${source.replaceAll('&', '&amp;')}</annotation></semantics></math></td></tr></table>`,
  );

  const [, cell] = /^\| \$+(.*?)\$+ \|/m.exec(mdastToMarkdown(page)) ?? [];
  expect(draw(cell ?? '', false, 'mathml')).toBe(draw(inLine, false, 'mathml'));
});

test('a label keeps the signs that TeX reads as its own', () => {
  const page = htmlToMdast('<math><mtext>C:\\data ~ 2^3 {5%}</mtext></math>');

  const [, tex] = /^\$+(.*?)\$+$/m.exec(mdastToMarkdown(page)) ?? [];
  const drawn = draw(tex ?? '', false, 'mathml').replace(/<[^>]+>/g, '');
  expect(drawn.replaceAll('\u00a0', ' ')).toBe('C:\\data ~ 2^3 {5%}');
});

test.each([
  ['two full rows', ['1234', '5678']],
  ['one full row', ['1234']],
  ['one row of five with gaps', [' 1 23']],
])('a table as wide as the page keeps all of its numbers: %s', (_shape, rows) => {
  const cell = (sign: string) => `<mtd>${sign.trim() && `<mn>${sign}</mn>`}</mtd>`;
  const table = rows.map((row) => `<mtr>${[...row].map(cell).join('')}</mtr>`).join('');
  const page = htmlToMdast(`<math display="block"><mtable width="100%">${table}</mtable></math>`);

  const [formula] = page.children;
  const tex = formula?.type === 'math' ? formula.value : '';
  expect(tex).toMatch(/^\\begin\{matrix\}.*\\end\{matrix\}$/);
  expect(tex.replace(/[^\d&\\]|\\(?:begin|end)/g, '')).toBe(
    rows.map((row) => [...row].map((sign) => sign.trim()).join('&')).join('\\\\'),
  );
});

test.each([
  ['four full cells', ['50%', '', '50%', ''], 'a & b & c & d'],
  ['one cell with a list of widths', ['50%,,50%,'], 'a'],
  ['full cells with widths of their own', ['50%', '2em', '50%', '2em'], '& b & & d', ' b d'],
])(
  'a row is no numbered formula because of its widths: %s',
  (_row, widths, cells, signs = 'abcd') => {
    const row = widths.map((width, at) => {
      const sign = (signs[at] ?? '').trim();
      return `<mtd width="${width}">${sign && `<mi>${sign}</mi>`}</mtd>`;
    });
    const page = htmlToMdast(
      `<math display="block"><mtable width="100%"><mtr>${row.join('')}</mtr></mtable></math>`,
    );

    expect(page.children).toMatchObject([
      { type: 'math', value: `\\begin{matrix} ${cells} \\end{matrix}` },
    ]);
  },
);

test('operators and brackets that a page writes as words stay words', () => {
  const page = htmlToMdast(
    '<math><munder><mo movablelimits="false">lim</mo><mi>x</mi></munder><mo fence="true">OPEN</mo><munder><mo movablelimits="true">max</mo><mi>y</mi></munder></math>',
  );

  expect(JSON.stringify(page)).toContain(String.raw`\\lim\\limits_x\\operatorname{OPEN}\\max_y`);
});
