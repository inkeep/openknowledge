import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isPagePath } from '../../../src/lib/listed-entry.ts';
import { BrainListingError, readListedDocumentNames } from '../../brain-listing.test-helper.ts';
import { brainFileActions } from './brain-mutation-requests.ts';
import { REQUIRED_FIXTURE_ENTRY_NAMES } from './fixtures.ts';

async function deletePathIfExists(
  baseURL: string,
  kind: 'file' | 'folder',
  path: string,
): Promise<void> {
  const answer = await brainFileActions(baseURL).delete({ kind, path });
  if (answer.status === 200 || answer.status === 404) return;
  throw new Error(
    `delete failed for ${kind}:${path}: ${answer.status} ${JSON.stringify(answer.body)}`,
  );
}

export async function resetContentToFixtureBaseline(
  baseURL: string,
  contentDir: string,
): Promise<void> {
  const preserved = new Set<string>(REQUIRED_FIXTURE_ENTRY_NAMES);
  for (const entry of readdirSync(contentDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (preserved.has(entry.name)) continue;
    if (entry.isDirectory()) {
      await deletePathIfExists(baseURL, 'folder', entry.name);
      continue;
    }
    if (isPagePath(entry.name)) {
      await deletePathIfExists(baseURL, 'file', entry.name);
      continue;
    }
    rmSync(join(contentDir, entry.name), { recursive: true, force: true });
  }
  for (const path of await listedDocumentPaths(baseURL)) {
    if (path.startsWith('.')) continue;
    if (preserved.has(path) || preserved.has(path.split('/')[0] ?? '')) continue;
    await deletePathIfExists(baseURL, 'file', path);
  }
}

async function listedDocumentPaths(baseURL: string): Promise<string[]> {
  try {
    return await readListedDocumentNames(baseURL);
  } catch (error) {
    if (error instanceof BrainListingError) return [];
    throw error;
  }
}
