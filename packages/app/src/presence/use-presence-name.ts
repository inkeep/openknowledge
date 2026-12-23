import { type PublicApiOutputs, UNKNOWN_KIND } from '@inkeep/openknowledge-core/public-api';
import type { AwarenessUser } from '@inkeep/openknowledge-core/types/awareness';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { QueryObserver, queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import type { BrainAccessClassification } from '@/cloud-web/brain-access';
import {
  presentedBrainAccessAt,
  subscribePresentedBrainAccess,
  usePresentedBrainAccessAt,
} from '@/cloud-web/file-access';
import { getBrainScope } from '@/lib/brain-scope';
import { channelReadPolicy, queryClient } from '@/lib/data/query-client';
import { readKey } from '@/lib/data/settings-keys';
import { v1LoadFailure } from '@/lib/data/sources';
import { i18n } from '@/lib/i18n';
import { connectPublicApi } from '@/lib/public-api-client';

type PresenceIdentity = Pick<AwarenessUser, 'name' | 'principalId' | 'fallbackRole'>;
type BrainMember = PublicApiOutputs['brains']['members']['get'];

export function presenceFallbackRole(role: unknown): AwarenessUser['fallbackRole'] {
  return role === 'owner' || role === 'member' || role === 'guest' ? role : undefined;
}

function memberOptions(user: PresenceIdentity, access: BrainAccessClassification | null) {
  if (
    !user.fallbackRole ||
    !user.principalId ||
    access?.kind !== 'member' ||
    access.brain.workspaceStanding !== 'member'
  )
    return queryOptions<BrainMember | null>({
      queryKey: ['presence-no-email'],
      queryFn: skipToken,
    });
  const input = { brainId: access.brain.id, userId: user.principalId };
  return queryOptions({
    ...channelReadPolicy(['project-authorization']),
    queryKey: readKey(access.principalId, ['brains', 'members', 'get'], input),
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const api = await connectPublicApi({ validation: 'full' });
      signal.throwIfAborted();
      if (!api) return null;
      try {
        return await api.brains.members.get(input, { signal });
      } catch (error) {
        throw v1LoadFailure({ signal }, 'brains.members.get', error);
      }
    },
  });
}

function memberEmail(member: BrainMember | null) {
  return member && member.kind !== UNKNOWN_KIND ? member.user.email : null;
}

const roleLabels = {
  owner: msg({ message: 'Owner', context: 'access role' }),
  member: msg`Member`,
  guest: msg`Guest`,
};

export function usePresenceName(user: AwarenessUser): string {
  const { _ } = useLingui();
  const access = usePresentedBrainAccessAt(getBrainScope().brainPath);
  const email = useQuery({ ...memberOptions(user, access), select: memberEmail }, queryClient);
  if (!user.fallbackRole) return user.name;
  return email.isSuccess && email.data ? email.data : _(roleLabels[user.fallbackRole]);
}

export function watchPresenceName(
  user: PresenceIdentity,
  show: (name: string) => void,
): () => void {
  if (!user.fallbackRole) {
    show(user.name);
    return () => {};
  }
  const role = roleLabels[user.fallbackRole];
  const { brainPath } = getBrainScope();
  const options = () => ({
    ...memberOptions(user, brainPath ? presentedBrainAccessAt(brainPath) : null),
    select: memberEmail,
  });
  const observer = new QueryObserver(queryClient, options());
  const update = () => {
    const email = observer.getCurrentResult();
    show(email.isSuccess && email.data ? email.data : i18n._(role));
  };
  const stopRead = observer.subscribe(update);
  const stopAccess = subscribePresentedBrainAccess(() => observer.setOptions(options()));
  const stopLocale = i18n.on('change', update);
  update();
  return () => {
    stopRead();
    stopAccess();
    stopLocale();
  };
}
