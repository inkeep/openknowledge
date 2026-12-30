import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { notFound, redirect } from '@tanstack/react-router';
import { hashNamesDocumentOrFolder } from '@/lib/doc-hash';
import { revealEditor } from '@/lib/reveal-editor';
import { requestArrivalFocus } from '../brain-switch';
import { cloudBrainPath } from '../this-computer-paths';
import { arrivalHash, type CloudBrainSearch, finishArrival, prepareArrival } from './brain-arrival';
import {
  type CloudBrainArrival,
  type CloudBrainIdentity,
  classifyCloudBrain,
  startShownBrainEntry,
} from './brain-route';

export type UnshownCloudBrain = Exclude<CloudBrainArrival, { readonly kind: 'shown' }>;

export interface CloudBrainEntry {
  readonly brain: CloudBrainIdentity;
  readonly hash: string | undefined;
  readonly arrival: UnshownCloudBrain;
}

export async function enterCloudBrain(
  brainId: string,
  search: CloudBrainSearch,
  linkedHash: string,
  signal: AbortSignal,
): Promise<CloudBrainEntry> {
  const parsedId = parseCloudBrainId(brainId);
  const server = search.server === undefined ? undefined : parseCloudServer(search.server);
  if (parsedId === undefined || server === undefined) throw notFound();
  const brain: CloudBrainIdentity = { host: 'cloud', server, brainId: parsedId };
  const { destination } = search;
  const hash =
    arrivalHash(brain, destination) ?? (linkedHash === '' ? undefined : `#${linkedHash}`);
  const arrival = await classifyCloudBrain(brain, { opens: true });
  if (arrival.kind === 'shown') {
    prepareArrival(brain, destination);
    if (hash !== undefined && hashNamesDocumentOrFolder(hash)) revealEditor();
    finishArrival(brain, destination);
    if (!signal.aborted) startShownBrainEntry(arrival.brain, hash);
    throw redirect({
      to: '/$workspace/$brain/',
      params: { workspace: arrival.brain.workspace, brain: arrival.brain.brain },
      hash: hash?.replace(/^#/, ''),
      replace: true,
    });
  }
  requestArrivalFocus(cloudBrainPath(parsedId));
  return { brain, hash, arrival };
}
