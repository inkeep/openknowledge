import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { onTestFinished } from 'vitest';
import * as Y from 'yjs';
import { brainDocumentSocket } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import { documentLineageId } from '@/editor/extensions/doc-context';
import { type BrainFilesSubject, describeBrainFiles } from './brain-files-contract.test-helper';
import { brainFilesStandIn } from './brain-files-stand-in.test-helper';
import { assetItem } from './file-items.test-helper';

function standIn(): BrainFilesSubject {
  const files = brainFilesStandIn();
  return {
    putImage: (path) => files.add(assetItem(path)),
    send: async (method, path, body) => {
      const url = new URL(`/v1/brains/local/${path}`, 'http://127.0.0.1');
      const answer = files.answer(url, { method, body: JSON.stringify(body) });
      if (answer === undefined) throw new Error(`The stand-in has no answer for ${method} ${path}`);
      return answer;
    },
    firstSync: async (path) => {
      const synced = Promise.withResolvers<void>();
      const socket = new HocuspocusProviderWebsocket({
        url: 'ws://127.0.0.1/collab',
        WebSocketPolyfill: brainDocumentSocket(
          (page) => files.textOf(page) ?? '',
          undefined,
          files.idAt,
        ),
      });
      const provider = new HocuspocusProvider({
        websocketProvider: socket,
        name: path,
        document: new Y.Doc(),
        token: '{}',
        onSynced: () => synced.resolve(),
      });
      onTestFinished(() => {
        provider.destroy();
        socket.destroy();
      });
      provider.attach();
      await synced.promise;
      return {
        id: documentLineageId(provider.document),
        text: provider.document.getText('source').toString(),
        blocks: provider.document.getXmlFragment('default').toString(),
      };
    },
  };
}

describeBrainFiles('the stand-in server', standIn);
