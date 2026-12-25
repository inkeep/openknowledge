import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type HocuspocusAuthToken, loadPrincipal } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { bootFolderHostRig, documentHistory } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

function openPage(host: LocalFolderHost, name: string, token: HocuspocusAuthToken) {
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `${host.url.replace('http:', 'ws:')}/collab`,
    name,
    document,
    token: JSON.stringify({ ...token, clientConnectionType: 'browser' }),
  });
  onTestFinished(() => provider.destroy());
  return new Promise<Y.Doc>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} did not sync`)), 10_000);
    provider.on('synced', () => {
      clearTimeout(timer);
      resolve(document);
    });
    provider.on('authenticationFailed', ({ reason }: { reason: string }) => {
      clearTimeout(timer);
      reject(new Error(`${name} was refused: ${reason}`));
    });
  });
}

test.each([
  { page: 'notes.md', described: 'a page that exists', exists: true },
  { page: 'fresh.md', described: 'a page that has no document yet', exists: false },
])(
  'an edit a window types into $described is stored under the person the window names',
  async ({ page, exists }) => {
    const rig = await bootFolderHostRig({ 'notes.md': '# Notes\n' });
    onTestFinished(() => rig.close());
    const principal = await loadPrincipal(rig.folder);
    const tabSessionId = randomUUID();
    const document = await openPage(rig.host, page, {
      principalId: principal.id,
      tabSessionId,
      collaborationRoleHint: 'page',
    });
    const newestVersion = async () => (await documentHistory(rig.host, page)).versions[0];
    const before = await newestVersion();
    expect(
      rig.host.localBrain.storage.docRegistry.idForPath(storedDocumentPath(page)) !== undefined,
    ).toBe(exists);

    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('Typed in a window.')]);
    document.getXmlFragment('default').push([paragraph]);

    await expect
      .poll(async () => (await newestVersion())?.version, { timeout: 10_000, interval: 100 })
      .not.toBe(before?.version);
    expect((await newestVersion())?.contributors.map(({ userId }) => userId)).toEqual([
      principal.id,
    ]);
    expect(await readFile(join(rig.folder, page), 'utf8')).toContain('Typed in a window.');
  },
);
