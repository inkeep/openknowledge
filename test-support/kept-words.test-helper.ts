export function checkWords(
  id: number,
  actions: string,
  saved: string,
  expected: string,
  run: string,
) {
  const problems: string[] = [];
  for (const word of new Set(expected.match(/\w+/g))) {
    const copies = saved.split(word).length - 1;
    if (!copies) problems.push(`missing or torn: ${word}`);
    if (copies > 1) problems.push(`doubled: ${word}`);
    if (new RegExp(`[a-zA-Z0-9]${word}|${word}[a-zA-Z0-9]`).test(saved))
      problems.push(`glued: ${word}`);
  }
  if (!problems.length) return;
  throw new Error(
    [
      actions,
      'Saved:',
      saved,
      ...problems,
      'Run from public/openknowledge:',
      `corepack pnpm --dir packages/${run} -t 'story ${id} '`,
    ].join('\n'),
  );
}
