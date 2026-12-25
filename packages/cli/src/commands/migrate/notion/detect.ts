import { readFileSync } from 'node:fs';

const ID_SUFFIXED_MD = / [0-9a-f]{32}\.mdx?$/i;
const BASE64_IMAGE = /data:image\/[a-z0-9.+-]+;base64,/i;

function isHtmlExport(files: readonly string[]) {
  return (
    !files.some((file) => /\.mdx?$/i.test(file)) &&
    files.some((file) => / [a-f0-9]{32}\.html$/i.test(file))
  );
}

export function isNotionExport(
  files: readonly string[],
  onUnreadable?: (path: string) => void,
): boolean {
  if (isHtmlExport(files)) return false;
  for (const f of files) {
    if (f.endsWith('_all.csv')) return true;
    if (ID_SUFFIXED_MD.test(f)) return true;
  }
  for (const f of files) {
    if (!/\.mdx?$/i.test(f)) continue;
    try {
      if (BASE64_IMAGE.test(readFileSync(f, 'utf8'))) return true;
    } catch {
      onUnreadable?.(f);
    }
  }
  return false;
}

export const ZIP_HINT =
  'Unzip the download and any inner ZIP files that contain export parts. Run again on the folder with the Markdown pages.';

export function exportHint(files: readonly string[]) {
  if (isHtmlExport(files))
    return 'This looks like an HTML export. Export again from Notion as Markdown & CSV, then unzip the download.';
  if (!files.some((file) => /\.mdx?$/i.test(file)) && files.some((file) => /\.zip$/i.test(file)))
    return ZIP_HINT;
  return 'No files changed. A previous cleanup with --strip-ids may have removed the markers. Check the folder before using --force.';
}
