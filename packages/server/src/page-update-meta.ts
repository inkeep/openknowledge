interface TextHunk {
  readonly index: number;
  readonly remove: number;
  readonly insert: string;
  readonly blank?: boolean;
}

export function insertBehindFirstLetter(text: string, hunk: TextHunk): readonly TextHunk[] {
  const { index, remove, insert, blank } = hunk;
  const first = (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
  if (blank || insert === '' || remove <= first) return [hunk];
  return [
    { index, remove: first, insert: '' },
    { index: index + first, remove: remove - first, insert, blank: true },
  ];
}

export const pageUpdateMeta = () => ({
  mapping: new Map(),
  isOMark: new Map(),
  splitHunk: insertBehindFirstLetter,
});
