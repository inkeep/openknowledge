import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { currentRoute } from '@/lib/app-route';
import { getBrainScopeGeneration } from '@/lib/brain-scope';
import { writeInPageCreatedFromLink } from '@/lib/create-page';
import { type CreatePageResult, createPageRequest } from '@/lib/create-page-request';
import { hashWithoutSection } from '@/lib/doc-hash';
import {
  beginCreatedFileFocus,
  dropRenameFocus,
  hasInputWaitingFor,
  moveCreatedFileFocus,
} from './rename-focus-intent';

export function openerOfPageBeingMade(): (path: DocumentPath) => void {
  const generation = getBrainScopeGeneration();
  const startedFrom = hashWithoutSection(currentRoute());
  return (path) => {
    const isStillThere = hashWithoutSection(currentRoute()) === startedFrom;
    if (isStillThere || hasInputWaitingFor(path)) writeInPageCreatedFromLink(path, generation);
  };
}

export async function typeIntoPageBeingMade({
  path,
}: {
  readonly path: string;
}): Promise<CreatePageResult> {
  const unconfirmedPath = `/${path}`;
  const generation = getBrainScopeGeneration();
  const typing = beginCreatedFileFocus(unconfirmedPath);
  const result = await createPageRequest({ path });
  if (generation !== getBrainScopeGeneration()) return result;
  const isKnownNotMade =
    !result.ok &&
    (result.error.kind === 'http' || (result.error.kind === 'network' && result.error.notSent));
  if (isKnownNotMade) dropRenameFocus(typing);
  else moveCreatedFileFocus(unconfirmedPath, result.ok ? result.path : path);
  return result;
}
