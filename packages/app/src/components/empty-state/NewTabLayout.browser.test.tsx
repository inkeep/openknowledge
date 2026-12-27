import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { useIsFetching } from '@tanstack/react-query';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { shellQueries } from '@/cloud-web/shell-data';
import { localBrain } from '@/cloud-web/this-mac-home.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { BRAIN_ID as CLOUD_BRAIN_ID, cloudBrain } from '@/lib/cloud-brain-window.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { useShownBrainName } from '@/lib/shown-brain-listing';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { NewTabLayout } from './NewTabLayout';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const BRAIN_ID = issued(parseDeviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69'));
const LOCAL_BRAIN = {
  brain: { host: 'device', brainId: BRAIN_ID },
  server: 'http://127.0.0.1:47001',
} as const;
const NAMED = 'Field notes';
const LIST_KEY = thisComputerBrainsReadOptions().queryKey;

let endpoint: LocalEndpointStandIn;

beforeEach(() => {
  endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer('https://cloud.example')),
      ...endpoint.inputs,
    }),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  switchBrainScope({ brainPath: null });
});

function holdOpenBrain() {
  window.okDesktop = { platform: 'darwin' } as unknown as OkDesktopBridge;
  onTestFinished(() => {
    delete window.okDesktop;
  });
  const answer = Promise.withResolvers<Response>();
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer('https://cloud.example')),
      ...endpoint.inputs,
      fetch: async (input, init) => {
        const { origin, pathname } = new URL(input);
        if (origin !== LOCAL_BRAIN.server) return endpoint.inputs.fetch(input, init);
        if (pathname !== `/v1/brains/${BRAIN_ID}`) throw new Error(`unexpected read ${pathname}`);
        return answer.promise;
      },
    }),
  );
  return answer;
}

function named(name: string) {
  return Response.json({
    kind: 'local',
    id: BRAIN_ID,
    name,
    alias: null,
    description: '',
    folder: '/Users/tester/notes',
  });
}

async function listTheBrainAs(name: string) {
  queryClient.setQueryData(LIST_KEY, [localBrain(BRAIN_ID, name)]);
  await expect.poll(() => screen.getByRole('status').textContent).toBe(`listed as ${name}`);
}

function ReadStatus() {
  const listedName = useShownBrainName();
  const reading = useIsFetching({}, queryClient) > 0;
  return <output>{reading ? 'reading' : `listed as ${listedName}`}</output>;
}

function renderNewTab(heading?: 'brain-name', width = 'w-[48rem]') {
  renderWithI18n(
    <div className={`h-[40rem] ${width} pt-24`}>
      <NewTabLayout heading={heading}>
        <div data-testid="composer" className="h-28 rounded-2xl border bg-card" />
      </NewTabLayout>
      <ReadStatus />
    </div>,
  );
}

function headingText() {
  return screen.queryByRole('heading')?.textContent ?? null;
}

describe('a heading that names a Cloud brain', () => {
  test('follows a rename without reopening it', async () => {
    const brain = cloudBrain(CLOUD_BRAIN_ID);
    enterBrain({ brain, name: 'Docs' });
    renderNewTab('brain-name');
    expect(headingText()).toBe('Docs');

    const { queryKey } = shellQueries(brain.account.accountId).brains(brain.workspaceId);
    act(() => {
      queryClient.setQueryData<unknown>(queryKey, {
        items: [{ id: CLOUD_BRAIN_ID, name: 'Handbook' }],
      });
    });

    await expect.poll(headingText).toBe('Handbook');
  });
});

describe('a heading that names a brain on this computer', () => {
  test('names a brain that is already listed in its first frame', () => {
    holdOpenBrain();
    queryClient.setQueryData(LIST_KEY, [localBrain(BRAIN_ID, 'Field notes')]);
    enterBrain(LOCAL_BRAIN);
    renderNewTab('brain-name');
    expect(headingText()).toBe(NAMED);
  });

  test('waits for the brain to give its name, holding its place, when no list has it', async () => {
    const openBrain = holdOpenBrain();
    enterBrain(LOCAL_BRAIN);
    renderNewTab('brain-name');
    expect(headingText()).toBeNull();
    const heldTop = screen.getByTestId('composer').getBoundingClientRect().top;

    openBrain.resolve(named('Field notes'));

    await expect.poll(headingText).toBe(NAMED);
    expect(screen.getByTestId('composer').getBoundingClientRect().top).toBe(heldTop);
  });

  test('stays put when a late list has the same name, and follows a rename the list brings', async () => {
    const name = 'Field notes from the northern survey';
    holdOpenBrain().resolve(named(name));
    enterBrain(LOCAL_BRAIN);
    renderNewTab('brain-name', 'w-[22rem]');
    await expect.poll(headingText).toBe(name);
    const top = screen.getByTestId('composer').getBoundingClientRect().top;

    await listTheBrainAs(name);
    expect(headingText()).toBe(name);
    expect(screen.getByTestId('composer').getBoundingClientRect().top).toBe(top);

    await listTheBrainAs('Field notes');
    expect(headingText()).toBe(NAMED);
  });

  test('holds its place when the brain gives no answer, also while it is asked again, until a list has it', async () => {
    holdOpenBrain().resolve(new Response(null, { status: 503 }));
    enterBrain(LOCAL_BRAIN);
    renderNewTab('brain-name');
    await expect.poll(() => screen.getByRole('status').textContent).toBe('listed as null');
    expect(headingText()).toBeNull();
    const heldTop = screen.getByTestId('composer').getBoundingClientRect().top;

    const askedAgain = holdOpenBrain();
    void queryClient.refetchQueries();
    await expect.poll(() => screen.getByRole('status').textContent).toBe('reading');
    expect(headingText()).toBeNull();
    askedAgain.resolve(new Response(null, { status: 503 }));

    await listTheBrainAs('Field notes');
    expect(headingText()).toBe(NAMED);
    expect(screen.getByTestId('composer').getBoundingClientRect().top).toBe(heldTop);
  });
});

test('a new tab says the same in every brain, in its first frame, before the brain answers', () => {
  holdOpenBrain();
  enterBrain(LOCAL_BRAIN);
  renderNewTab();
  expect(headingText()).toBe("Let's build knowledge.");
});
