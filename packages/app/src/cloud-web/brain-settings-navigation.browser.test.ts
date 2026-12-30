import { createMemoryHistory } from '@tanstack/react-router';
import { expect, test } from 'vitest';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { openBrainSettingsFor } from './brain-switch';
import { DESKTOP_CLOUD_SERVER } from './desktop-window/desktop-window.test-helper';
import { createShellRouter } from './router';

const ATLAS = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function routerAt(address: string) {
  const endpoint = createLocalEndpointStandIn();
  return createShellRouter({
    clients: createDesktopClients({ cloudServer: DESKTOP_CLOUD_SERVER, ...endpoint.inputs }),
    history: createMemoryHistory({ initialEntries: [address] }),
    windowKind: 'main',
  });
}

function shown(router: ReturnType<typeof routerAt>): string {
  const { pathname, searchStr, hash } = router.state.location;
  return `${pathname}${searchStr}${hash === '' ? '' : `#${hash}`}`;
}

test('settings for the brain on screen open over the note it shows, as an entry Close can go back from', async () => {
  const router = routerAt(`/this-device/${ATLAS}/#/notes`);
  await router.load();
  expect(router.state.matches.at(-1)).toMatchObject({
    routeId: '/this-device/$brainId/',
    status: 'success',
  });

  await openBrainSettingsFor(
    router,
    {
      workspace: 'this-device',
      brain: ATLAS,
      brainId: null,
      name: 'Atlas',
      refreshBrains: () => undefined,
    },
    'preferences',
  );

  expect(shown(router)).toBe(`/this-device/${ATLAS}/?settings=preferences#/notes`);
  expect(router.history.location.state.brainSettingsOpenedHere).toBe(true);
});
