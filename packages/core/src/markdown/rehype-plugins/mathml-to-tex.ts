import type { Element } from 'hast';
import { textOf } from './text-of.ts';

type Names = ReadonlyMap<string, string>;
type Write = (el: Element, isDisplay: boolean) => string;

function namesIn(pairs: string): Names {
  return new Map(Array.from(pairs.matchAll(/(\S+) (\S+)/g), ({ 1: key, 2: name }) => [key, name]));
}

const SYMBOLS = namesIn(`
  α alpha β beta γ gamma δ delta ϵ epsilon ε varepsilon ζ zeta η eta θ theta ϑ vartheta ι iota
  κ kappa λ lambda μ mu ν nu ξ xi π pi ρ rho ϱ varrho σ sigma τ tau υ upsilon ϕ phi φ varphi
  χ chi ψ psi ω omega Γ Gamma Δ Delta Θ Theta Λ Lambda Ξ Xi Π Pi Σ Sigma Υ Upsilon Φ Phi Ψ Psi
  Ω Omega ∂ partial ∇ nabla ∞ infty ℓ ell ℏ hbar ∅ emptyset ∀ forall ∃ exists ¬ neg ∠ angle
  ⊤ top ⊥ perp ′ prime ± pm ∓ mp × times ÷ div ⋅ cdot ∘ circ ⋆ star ∙ bullet ⊕ oplus ⊗ otimes
  ⊙ odot ∩ cap ∪ cup ∧ wedge ∨ vee ∖ setminus ≤ le ≥ ge ≠ ne ≡ equiv ≈ approx ∼ sim ≃ simeq
  ≅ cong ∝ propto ≪ ll ≫ gg ∈ in ∉ notin ∋ ni ⊂ subset ⊆ subseteq ⊃ supset ⊇ supseteq ∣ mid
  ∥ parallel → to ← leftarrow ↔ leftrightarrow ⇒ Rightarrow ⇐ Leftarrow ⇔ Leftrightarrow
  ⟶ longrightarrow ⟹ Longrightarrow ⟺ Longleftrightarrow ↦ mapsto ↑ uparrow ↓ downarrow
  ↕ updownarrow ⇑ Uparrow ⇓ Downarrow ⇕ Updownarrow
  ∴ therefore ∵ because ∑ sum ∏ prod ∐ coprod ∫ int ∬ iint ∭ iiint ∮ oint ⋃ bigcup ⋂ bigcap
  ⋁ bigvee ⋀ bigwedge ⨁ bigoplus ⨂ bigotimes … ldots ⋯ cdots ⋮ vdots ⋱ ddots ⟨ langle ⟩ rangle
  ⌊ lfloor ⌋ rfloor ⌈ lceil ⌉ rceil ~ sim \\ backslash
`);
const FUNCTION =
  /^(?:arc(?:cos|sin|tan)|arg|cosh?|coth?|csc|deg|det|dim|exp|gcd|hom|inf|ker|lg|lim|ln|log|max|min|Pr|sec|sinh?|sup|tanh?)$/;
const LIMITS_IN_DISPLAY =
  /^\\(?:sum|prod|coprod|big(?:cup|cap|vee|wedge|oplus|otimes)|det|gcd|inf|lim|max|min|Pr|sup|operatorname\*\{[^{}]*\})$/;
const INTEGRAL = /^\\(?:i{1,3}nt|oint)$/;
const LOOKS_LIKE_ITS_STYLE =
  /\\(?:frac|lim|max|min|sup|inf|sum|prod|i{1,3}nt|oint|big[a-z]+)(?![a-z])/;
const STANDS_CLOSE = /^[∏∐∑∫-∰⋀-⋃⨀-⨆′…⋯.!]$/;

const LETTERS = namesIn(`
  bold mathbf bold-italic boldsymbol double-struck mathbb fraktur mathfrak italic mathit
  monospace mathtt normal mathrm sans-serif mathsf script mathcal
`);
const TEXT_SIGNS = namesIn('\\ textbackslash ~ textasciitilde ^ textasciicircum');
const WORDS = namesIn('bold textbf italic textit monospace texttt sans-serif textsf');
const SPACES: Names = new Map([
  ['\u200a', ''],
  ['\u2009', '\\,'],
  ['\u2005', '\\:'],
  ['\u2005\u200a', '\\;'],
  ['\u2009\u2063', '\\!'],
  ['1em', '\\quad '],
  ['2em', '\\qquad '],
]);
const SIZES = namesIn('1.2em big 1.8em Big 2.4em bigg 3em Bigg 3.0em Bigg');
const ACCENTS = namesIn(
  '^ hat ~ tilde ˉ bar ¯ bar \u20d7 vec ˙ dot ¨ ddot ˇ check ˘ breve ˊ acute ˋ grave ˚ mathring',
);
const WIDE_ABOVE = namesIn(
  '^ widehat ~ widetilde ‾ overline ¯ overline ⏞ overbrace → overrightarrow ← overleftarrow',
);
const WIDE_BELOW = namesIn('‾ underline ⏟ underbrace → underrightarrow ← underleftarrow');
const LONG_ARROWS = namesIn('→ xrightarrow ← xleftarrow ⇒ xRightarrow ⇔ xLeftrightarrow');
const FRAMES = namesIn('box boxed updiagonalstrike cancel downdiagonalstrike bcancel');
const FENCED_TABLES = namesIn(
  '() pmatrix [] bmatrix \\{\\} Bmatrix || vmatrix \\|\\| Vmatrix \\{. cases',
);

function partsOf(el: Element): Element[] {
  return el.children.filter(
    (child): child is Element =>
      child.type === 'element' &&
      !(child.tagName === 'mo' && /^[\u200b\u2061-\u2064]$/.test(textOf(child))),
  );
}

function signOf(el: Element | undefined): string {
  return el
    ? textOf(el)
        .normalize('NFC')
        .replace(/[\u200b\u2061-\u2064]/g, '')
        .trim()
    : '';
}

function attribute(el: Element | undefined, name: string): string {
  return String(el?.properties[name] ?? '');
}

function join(pieces: readonly string[]): string {
  let last = '';
  const apart = pieces.map((piece) => {
    const runsOn = /^\w/.test(piece) && /(?:\\[A-Za-z]+|[_^]\w)$/.test(last);
    last = piece || last;
    return runsOn ? ` ${piece}` : piece;
  });
  return apart
    .join('')
    .replace(/(\\math[a-z]+\{)\w+\}(?:\1\w+\})+(?![_^])/g, (run, command: string) => {
      return `${command}${run.replaceAll(command, '').replaceAll('}', '')}}`;
    })
    .replace(/(^|[([{]| = ) *([-+]) /g, '$1$2')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function mathOf(text: string): string {
  const signs = Array.from(text.matchAll(/(.)(\u0338?)/gsu), ([, sign, stroke]) => {
    const name = /[{}%$#&_]/.test(sign) ? sign : SYMBOLS.get(sign);
    const tex = name ? `\\${name}` : sign;
    return stroke ? `\\not ${tex}` : tex;
  });
  return join(signs).replaceAll('−', '-').replaceAll('∗', '*').replaceAll('\u2009', '\\,');
}

function wordsOf(text: string): string {
  return text
    .replace(/[\u200b\u2061-\u2064]/g, '')
    .replace(/[\\~^{}%$#&_]/g, (sign) => {
      const name = TEXT_SIGNS.get(sign);
      return name ? `\\${name}{}` : `\\${sign}`;
    })
    .replaceAll('\u00a0', ' ');
}

function delimiterOf(el: Element | undefined): string {
  const sign = signOf(el);
  if (sign === '∣') return '|';
  return /^[∥‖]$/.test(sign) ? '\\|' : mathOf(sign) || '.';
}

function isStretched(el: Element | undefined): boolean {
  if (el?.tagName !== 'mo' || attribute(el, 'minsize')) return false;
  if (attribute(el, 'fence') === 'true') return signOf(el).length <= 1;
  return attribute(el, 'stretchy') !== 'false' && /^[()[\]{}⌈⌉⌊⌋⟨⟩]$/.test(signOf(el));
}

function hasLines(table: Element): boolean {
  return ['columnlines', 'rowlines'].some((lines) => attribute(table, lines).includes('solid'));
}

function isBarless(el: Element): boolean {
  return Number.parseFloat(attribute(el, 'linethickness')) === 0;
}

function writeRow(parts: readonly Element[], isDisplay: boolean): string {
  const [opener] = parts;
  const closer = parts.length > 1 ? parts.at(-1) : undefined;
  if (!isStretched(opener) && !isStretched(closer)) {
    return join(parts.map((part) => write(part, isDisplay)));
  }
  const inside = parts.slice(isStretched(opener) ? 1 : 0, isStretched(closer) ? -1 : undefined);
  const left = isStretched(opener) ? delimiterOf(opener) : '.';
  const right = isStretched(closer) ? delimiterOf(closer) : '.';
  const only = inside.length === 1 ? inside[0] : undefined;
  const table = FENCED_TABLES.get(left + right);
  if (only?.tagName === 'mtable' && table && !hasLines(only)) return writeTable(only, table);
  if (only?.tagName === 'mfrac' && isBarless(only) && left + right === '()') {
    return `\\binom${inBraces(partsOf(only))}`;
  }
  const words = inside.map((part) =>
    isStretched(part) ? `\\middle${delimiterOf(part)} ` : write(part, isDisplay),
  );
  return `\\left${left} ${join(words)} \\right${right}`;
}

const writeAll: Write = (el, isDisplay) => writeRow(partsOf(el), isDisplay);

function inBraces(parts: readonly Element[]): string {
  return parts.map((part) => `{${write(part, false)}}`).join('');
}

function inBrackets(el: Element): string {
  const tex = write(el, false);
  return tex.includes(']') ? `[{${tex}}]` : `[${tex}]`;
}

function isOnePiece(el: Element): boolean {
  if (/^m(?:sub|sup|subsup)$/.test(el.tagName)) return false;
  if (!/^m(?:row|style|padded)$/.test(el.tagName)) return true;
  const [only, ...others] = partsOf(el);
  return others.length === 0 && only !== undefined && isOnePiece(only);
}

function scripts(below: Element | undefined, above: Element | undefined): string {
  const script = (sign: string, el: Element | undefined) => {
    const tex = el ? write(el, false) : '';
    return tex.length > 1 ? `${sign}{${tex}}` : tex && sign + tex;
  };
  const sign = signOf(above);
  return script('_', below) + (/^′+$/.test(sign) ? "'".repeat(sign.length) : script('^', above));
}

function writeBeside(el: Element, isDisplay: boolean): string {
  const [base, first, second] = partsOf(el);
  const [below, above] = el.tagName === 'msup' ? [undefined, first] : [first, second];
  const tex = write(base, isDisplay);
  if (isDisplay && LIMITS_IN_DISPLAY.test(tex)) return `${tex}\\nolimits${scripts(below, above)}`;
  return (isOnePiece(base) ? tex : `{${tex}}`) + scripts(below, above);
}

function writeAboveOrBelow(el: Element, isDisplay: boolean): string {
  const [base, first, second] = partsOf(el);
  const [below, above] = el.tagName === 'mover' ? [undefined, first] : [first, second];
  if (first.tagName === 'mo' && !second) {
    const wide = above ? WIDE_ABOVE : WIDE_BELOW;
    const accents = attribute(first, 'stretchy') === 'true' ? wide : ACCENTS;
    const accent = accents.get(signOf(first));
    if (accent && (above || accents === wide)) return `\\${accent}{${write(base, isDisplay)}}`;
  }
  const arrow = attribute(base, 'stretchy') === 'true' && LONG_ARROWS.get(signOf(base));
  if (arrow) {
    return `\\${arrow}${below ? inBrackets(below) : ''}{${above ? write(above, false) : ''}}`;
  }
  const tex = write(base, isDisplay).replace(/^\\operatorname\{/, '\\operatorname*{');
  if (/^\\(?:over|under)brace\{/.test(tex)) return tex + scripts(below, above);
  const placesLimits = isDisplay || attribute(base, 'movablelimits') === 'true';
  if (placesLimits && LIMITS_IN_DISPLAY.test(tex)) return tex + scripts(below, above);
  if (LIMITS_IN_DISPLAY.test(tex) || INTEGRAL.test(tex)) {
    return `${tex}\\limits${scripts(below, above)}`;
  }
  const withBelow = below ? `\\underset${inBraces([below])}{${tex}}` : tex;
  return above ? `\\overset${inBraces([above])}{${withBelow}}` : withBelow;
}

function shapeOf(cell: Element): string {
  const width = attribute(cell, 'width');
  return width === '50%' && partsOf(cell).length === 0 ? '-' : width || '+';
}

function writeTable(el: Element, fenced?: string): string {
  const rows = partsOf(el).map((row) =>
    partsOf(row).filter((cell) => !/mtr-glue|mml-eqn-num/.test(attribute(cell, 'className'))),
  );
  const shape = rows.map((cells) => cells.map(shapeOf).join(''));
  if (attribute(el, 'width') === '100%' && shape.join() === '-+-+') {
    const [, formula, , number] = rows[0];
    return `${write(formula, true)} \\tag*{${wordsOf(textOf(number))}}`;
  }
  const sides = attribute(el, 'columnalign')
    .split(' ')
    .map((side) => /^[lr]/.exec(side)?.[0] ?? 'c');
  const upright = attribute(el, 'columnlines').split(' ');
  const flat = attribute(el, 'rowlines').split(' ');
  const isAligned = attribute(el, 'columnspacing').startsWith('0em');
  const isArray = hasLines(el) || (!fenced && !isAligned && sides.some((side) => side !== 'c'));
  const aligned = sides[0] === 'c' ? 'gathered' : 'aligned';
  const name = isArray ? 'array' : (fenced ?? (isAligned ? aligned : 'matrix'));
  const columns = sides.map((side, at) => side + (upright[at] === 'solid' ? '|' : '')).join('');
  const lines = rows.map((cells, at) => {
    const line = cells.map((cell) => write(cell, isAligned)).join(' & ');
    return flat[at - 1] === 'solid' ? `\\hline ${line}` : line;
  });
  return `\\begin{${name}}${isArray ? `{${columns}}` : ''} ${lines.join(' \\\\ ')} \\end{${name}}`;
}

function writeStyle(el: Element, isDisplay: boolean): string {
  const style = attribute(el, 'scriptlevel') === '0' ? attribute(el, 'displaystyle') : '';
  const becomes = style ? style === 'true' : isDisplay;
  const tex = writeAll(el, becomes);
  const [color] = /^#?\w+$/.exec(attribute(el, 'mathcolor')) ?? [];
  if (color) return `\\textcolor{${color}}{${tex}}`;
  if (becomes === isDisplay || !LOOKS_LIKE_ITS_STYLE.test(tex)) return tex;
  if (tex.startsWith('\\frac') && isOnePiece(el)) return tex.replace('\\', becomes ? '\\d' : '\\t');
  return `{\\${becomes ? 'display' : 'text'}style ${tex}}`;
}

function writeLetters(el: Element, isDisplay: boolean): string {
  if (partsOf(el).length > 0) return writeAll(el, isDisplay);
  const letters = signOf(el);
  const variant = attribute(el, 'mathvariant');
  if (/^[A-Za-z]./.test(letters) && letters[1] !== '\u0338') {
    const isFunction = !variant && FUNCTION.test(letters);
    return isFunction ? `\\${letters}` : `\\operatorname{${mathOf(letters)}}`;
  }
  if (/^[∣∥‖]$/.test(letters)) return delimiterOf(el);
  const isUpright = variant === 'normal' && !/^[A-Za-z]$/.test(letters);
  const command = isUpright ? undefined : LETTERS.get(variant);
  return command ? `\\${command}{${mathOf(letters)}}` : mathOf(letters);
}

function writeOperator(el: Element, isDisplay: boolean): string {
  const sign = signOf(el);
  if (sign === 'mod') return ' \\bmod ';
  if (partsOf(el).length > 0) return writeAll(el, isDisplay);
  if (/^[A-Za-z]{2}/.test(sign)) return writeLetters(el, isDisplay);
  const size = SIZES.get(attribute(el, 'maxsize'));
  if (size) return `\\${size}${delimiterOf(el)} `;
  if (attribute(el, 'stretchy') === 'false') return sign && delimiterOf(el);
  if (/^[,;]$/.test(sign)) return `${sign} `;
  return STANDS_CLOSE.test(sign) ? mathOf(sign) : ` ${mathOf(sign)} `;
}

function writeNumber(el: Element): string {
  const digits = mathOf(signOf(el)).replaceAll(',', '{,}');
  const command = LETTERS.get(attribute(el, 'mathvariant'));
  return command ? `\\${command}{${digits}}` : digits;
}

function writeWords(el: Element): string {
  const text = textOf(el);
  if (/^\u00a0+$/.test(text)) return '~'.repeat(text.length);
  const words = wordsOf(text);
  const command = WORDS.get(attribute(el, 'mathvariant')) ?? 'text';
  return SPACES.get(text) ?? (words && `\\${command}{${words}}`);
}

function writeSpace(el: Element): string {
  if (attribute(el, 'linebreak') === 'newline') return ' \\\\ ';
  const [width] = /^-?[\d.]+(?:em|ex|px|pt)$/.exec(attribute(el, 'width')) ?? [];
  if (!width || Number.parseFloat(width) === 0 || attribute(el, 'mathbackground')) return '';
  return SPACES.get(width) ?? `\\hspace{${width}}`;
}

const WRITERS: ReadonlyMap<string, Write> = new Map<string, Write>([
  ['math', writeAll],
  ['semantics', (el, isDisplay) => writeRow(partsOf(el).slice(0, 1), isDisplay)],
  ['mrow', writeAll],
  ['mpadded', writeAll],
  ['mtd', writeAll],
  ['mstyle', writeStyle],
  ['mi', writeLetters],
  ['mo', writeOperator],
  ['mn', writeNumber],
  ['mtext', writeWords],
  ['mspace', (el, isDisplay) => writeSpace(el) + writeAll(el, isDisplay)],
  ['msup', writeBeside],
  ['msub', writeBeside],
  ['msubsup', writeBeside],
  ['mover', writeAboveOrBelow],
  ['munder', writeAboveOrBelow],
  ['munderover', writeAboveOrBelow],
  ['mfrac', (el) => (isBarless(el) ? '\\genfrac{}{}{0pt}{}' : '\\frac') + inBraces(partsOf(el))],
  ['msqrt', (el, isDisplay) => `\\sqrt{${writeAll(el, isDisplay)}}`],
  [
    'mroot',
    (el, isDisplay) => {
      const [base, degree] = partsOf(el);
      return `\\sqrt${inBrackets(degree)}{${write(base, isDisplay)}}`;
    },
  ],
  ['mtable', (el) => writeTable(el)],
  [
    'menclose',
    (el, isDisplay) => {
      const frame = FRAMES.get(attribute(el, 'notation'));
      const tex = writeAll(el, isDisplay || frame === 'boxed');
      return frame ? `\\${frame}{${tex}}` : tex;
    },
  ],
  [
    'mphantom',
    (el, isDisplay) => {
      const tex = writeAll(el, isDisplay);
      return tex && `\\phantom{${tex}}`;
    },
  ],
]);

function write(el: Element, isDisplay: boolean): string {
  return WRITERS.get(el.tagName)?.(el, isDisplay) ?? '';
}

function hasItsParts({ tagName }: Element, count: number): boolean {
  if (/^m(?:subsup|underover)$/.test(tagName)) return count === 3;
  return !/^m(?:sub|sup|under|over|frac|root)$/.test(tagName) || count === 2;
}

function isWritable(el: Element): boolean {
  if (el.tagName.startsWith('annotation')) return true;
  const parts = partsOf(el);
  return (
    (el.tagName === 'mtr' || WRITERS.has(el.tagName)) &&
    hasItsParts(el, parts.length) &&
    parts.every(isWritable)
  );
}

export function texFromMathMl(formula: Element): string {
  return isWritable(formula) ? write(formula, attribute(formula, 'display') === 'block') : '';
}
