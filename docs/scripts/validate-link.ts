import { printErrors, readFiles } from 'next-validate-link';
import { brokenLinks } from './docs-links';

async function checkLinks() {
  if (process.env.OK_ISOLATED_BUILD === '1' && !process.env.OK_DOCS_BUILD_PROFILE) {
    throw new Error('Use pnpm run build:isolated for an isolated docs build');
  }
  const root = process.env.OK_DOCS_BUILD_PROFILE ? '.isolated-content' : 'content';
  const docsFiles = await readFiles([`${root}/**/*.{md,mdx}`]);
  if (!docsFiles.length) throw new Error(`No docs found under ${root}`);

  printErrors(await brokenLinks(docsFiles, root), true);
}

void checkLinks();
