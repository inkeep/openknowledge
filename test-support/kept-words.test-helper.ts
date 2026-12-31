export function checkWords(
  id: number,
  actions: string,
  saved: string,
  expected: string,
  run: string,
  lines?: string,
) {
  const problems: string[] = [];
  for (const word of new Set(expected.match(/\w+/g))) {
    const copies = saved.split(word).length - 1;
    if (!copies) problems.push(`missing or torn: ${word}`);
    if (copies > 1) problems.push(`doubled: ${word}`);
    if (new RegExp(`[a-zA-Z0-9]${word}|${word}[a-zA-Z0-9]`).test(saved))
      problems.push(`glued: ${word}`);
  }
  if (lines !== undefined) {
    const wordsByLine = (text: string) =>
      text
        .replaceAll('&#x20;', ' ')
        .split('\n')
        .map((line) => line.match(/\w+/g)?.join(' ') ?? '')
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    if (wordsByLine(saved) !== wordsByLine(lines))
      problems.push('Expected these words on each line:', wordsByLine(lines));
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
