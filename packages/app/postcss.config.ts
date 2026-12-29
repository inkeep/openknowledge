import tailwindcss from '@tailwindcss/postcss';

export function plainDescendantSelector(selector: string): string {
  const inner = /^:is\((.+[ >]\*)\)$/.exec(selector)?.[1];
  if (inner === undefined) return selector;
  let depth = 0;
  for (const char of inner.replace(/\\./g, '')) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth < 0 || (depth === 0 && char === ',')) return selector;
  }
  return inner;
}

const plainDescendants = {
  postcssPlugin: 'plain-descendants',
  OnceExit(root: { walkRules: (each: (rule: { selectors: string[] }) => void) => void }) {
    root.walkRules((rule) => {
      rule.selectors = rule.selectors.map(plainDescendantSelector);
    });
  },
};

export default {
  plugins: [tailwindcss(), plainDescendants],
};
