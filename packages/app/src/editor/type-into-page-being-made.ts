import { getBrainScopeGeneration } from '@/lib/brain-scope';
import { type CreatePageResult, createPageRequest } from '@/lib/create-page-request';
import {
  beginCreatedFileFocus,
  dropRenameFocus,
  moveCreatedFileFocus,
} from './rename-focus-intent';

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
