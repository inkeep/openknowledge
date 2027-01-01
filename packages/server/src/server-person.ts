import {
  type DesktopProductName,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import { localServerContract, SERVER_PERSON_PATH } from '@inkeep/openknowledge-core/local-api';
import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';
import { implement } from '@orpc/server';
import { createPublicApiPolicyHandler } from './public-api/handler.ts';
import { createInstanceEndpoint } from './server-diagnostics.ts';
import { sendToServerInstance } from './server-diagnostics-client.ts';

type PersonName = DeviceSettingValue<'person.name'>;

export function createServerPersonEndpoint(
  secret: string,
  apply: (name: PersonName) => Promise<void>,
) {
  const update = implement(localServerContract.server.person.replace).handler(async ({ input }) => {
    await apply(input.name);
    return input;
  });
  const handler = createPublicApiPolicyHandler({ update });
  return createInstanceEndpoint(secret, SERVER_PERSON_PATH, handler, {
    name: 'server-person',
    refusal: 'Name request refused.',
  });
}

export const sendServerPerson = (
  lockDir: string,
  name: PersonName,
  signal: AbortSignal,
  channel: DesktopProductName = resolveDesktopProductName(),
) =>
  sendToServerInstance(lockDir, channel, (client) =>
    client.server.person.replace({ name }, { signal }),
  );
