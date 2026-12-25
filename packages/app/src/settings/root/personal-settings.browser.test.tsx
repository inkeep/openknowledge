import { type CloudAccountRef, CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { ACCOUNT_SETTINGS, type AccountSettingName } from '@inkeep/openknowledge-core/settings';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { SessionAnswer } from '@/lib/data/clients/clients';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { clients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  type PersonalSettingsReading,
  personalSettingsClient,
} from '@/lib/data/clients/personal-settings-client';
import { createQueryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { SettingsWriteError } from '@/lib/data/settings-write';
import { personalSettingsKey } from './personal-settings';
import { type PersonalSettingsPlace, SettingsRoot } from './settings-root';
import { useSetting } from './use-setting';

const ACCOUNT: CloudAccountRef = {
  server: CloudServerSchema.parse(location.origin),
  accountId: SETTINGS_API_ACCOUNT.id,
};
const HOSTS = ['web', 'desktop'] as const;
const NOTICE = { setting: 'Theme', location: 'Preferences', open: () => {} };

function SettingProbe({ name }: { readonly name: AccountSettingName }) {
  const { value, source, canChange, entry, state } = useSetting(name);
  return (
    <output data-testid={name} data-state={state} data-has-entry={entry !== undefined}>
      {JSON.stringify({ value, source, canChange })}
    </output>
  );
}

function settingsProbe() {
  return (
    <>
      {ACCOUNT_SETTINGS.map(({ name }) => (
        <SettingProbe key={name} name={name} />
      ))}
    </>
  );
}

function mount(place: PersonalSettingsPlace | undefined) {
  const queries = createQueryClient();
  const writer: { current?: ReturnType<typeof useSetting<'appearance.theme'>> } = {};
  function Writer() {
    const theme = useSetting('appearance.theme', NOTICE);
    writer.current = theme;
    const { saving, status, failure } = theme;
    return <output data-testid="write-state">{JSON.stringify({ saving, status, failure })}</output>;
  }
  const tree = (current: PersonalSettingsPlace | undefined) => {
    const children = (
      <>
        {settingsProbe()}
        {current === undefined ? null : <Writer />}
      </>
    );
    return (
      <QueryClientProvider client={queries}>
        {current === undefined ? children : <SettingsRoot place={current}>{children}</SettingsRoot>}
      </QueryClientProvider>
    );
  };
  const view = render(tree(place));
  onTestFinished(() => {
    view.unmount();
    queries.clear();
  });
  return {
    ...view,
    queries,
    showPlace: (next: PersonalSettingsPlace) => view.rerender(tree(next)),
    current: () => {
      if (writer.current === undefined)
        throw new Error('The personal settings writer is not mounted');
      return writer.current;
    },
  };
}

async function host(kind: (typeof HOSTS)[number]) {
  const fake = installSettingsApi({
    settings: { 'appearance.theme': 'light', 'editor.wordWrap': false },
  });
  onTestFinished(() => fake.uninstall());
  const endpoint = kind === 'desktop' ? createLocalEndpointStandIn() : undefined;
  await endpoint?.personalSettings.set({ 'appearance.theme': 'light', 'editor.wordWrap': false });
  const connections =
    endpoint === undefined
      ? clients()
      : createDesktopClients({ cloudServer: ACCOUNT.server, ...endpoint.inputs });
  const client = personalSettingsClient(connections, ACCOUNT, () => {});
  if (client === null) throw new Error('The test host has no personal settings client');
  return { fake, endpoint, place: { person: ACCOUNT, client } satisfies PersonalSettingsPlace };
}

async function expectReading(
  view: ReturnType<typeof mount>,
  name: AccountSettingName,
  value: unknown,
  source: string = 'chosen',
  canChange = true,
) {
  await expect
    .element(view.getByTestId(name))
    .toHaveTextContent(JSON.stringify({ value, source, canChange }));
}

function publishedChanges() {
  const received: unknown[] = [];
  const channel = new BroadcastChannel('ok-account-settings-v2');
  channel.onmessage = (event: MessageEvent<unknown>) => received.push(event.data);
  onTestFinished(() => channel.close());
  return received;
}

async function writesFinished(view: ReturnType<typeof mount>, count: number) {
  await vi.waitFor(() =>
    expect(
      view.queries
        .getMutationCache()
        .getAll()
        .map(({ state }) => state.status),
    ).toEqual(Array.from({ length: count }, () => 'success')),
  );
}

test('without a personal place each setting answers its list default as not changeable', async () => {
  const view = mount(undefined);
  for (const { name, default: value } of ACCOUNT_SETTINGS) {
    await expectReading(view, name, value, 'default', false);
    await expect.element(view.getByTestId(name)).toHaveAttribute('data-state', 'not-served');
  }
});

test.each(HOSTS)(
  '%s reads entries by name and sets and resets only the named setting, with keepalive as the page closes',
  async (kind) => {
    const { place, fake, endpoint } = await host(kind);
    const view = mount(place);
    await expectReading(view, 'appearance.theme', 'light');
    await expectReading(view, 'editor.wordWrap', false);
    act(() => {
      expect(view.current().set('dark')).toBe(true);
    });
    await expectReading(view, 'appearance.theme', 'dark');
    await writesFinished(view, 1);
    act(() => {
      view.current().reset({ closingPage: true });
    });
    await expectReading(view, 'appearance.theme', 'system', 'default');
    await writesFinished(view, 2);
    await expectReading(view, 'editor.wordWrap', false);
    const sent =
      endpoint === undefined
        ? fake.requests.filter(({ operation }) => operation === 'me.settings.update')
        : endpoint.requests.filter(({ method }) => method === 'PATCH');
    expect(sent.map(({ keepalive }) => keepalive === true)).toEqual([false, true]);
    if (endpoint === undefined)
      expect(
        fake.requests
          .filter(({ operation }) => operation === 'me.settings.update')
          .map(({ body }) => body),
      ).toEqual([{ set: { 'appearance.theme': 'dark' } }, { reset: ['appearance.theme'] }]);
    else
      expect(
        endpoint.requests
          .filter(({ method }) => method === 'PATCH')
          .every(({ url }) => url.pathname === '/v1/local/me/settings'),
      ).toBe(true);
  },
);

test.each(HOSTS)(
  '%s shows a pending choice immediately and restores the saved entry on refusal',
  async (kind) => {
    const { place, fake, endpoint } = await host(kind);
    const view = mount(place);
    await expectReading(view, 'appearance.theme', 'light');
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const cloudHold = endpoint === undefined ? fake.hold('me.settings.update') : undefined;
    if (endpoint === undefined) fake.failNext('me.settings.update', { status: 403 });
    else
      endpoint.answerLocal('me.settings.update', async () => {
        reached.resolve();
        await held.promise;
        return Response.json({ code: 'FORBIDDEN', message: 'Refused' }, { status: 403 });
      });
    act(() => {
      view.current().set('dark');
    });
    await (cloudHold?.reached ?? reached.promise);
    await expectReading(view, 'appearance.theme', 'dark');
    await vi.waitFor(() => expect(view.current().saving).toBe(true));
    cloudHold?.release();
    held.resolve();
    await vi.waitFor(() => expect(view.current().failure).toEqual({ kind: 'refused' }));
    await expectReading(view, 'appearance.theme', 'light');
  },
);

test('a desktop change ends superseded when the person signs in while the device reading is still cached', async () => {
  const { place, endpoint } = await host('desktop');
  if (endpoint === undefined) throw new Error('The desktop test needs its local endpoint');
  const device = { person: 'device', client: place.client } satisfies PersonalSettingsPlace;
  const view = mount(device);
  view.queries.setQueryData<SessionAnswer>(SIGNED_IN_SESSION_KEY, { status: 'signed-out' });
  await expectReading(view, 'appearance.theme', 'light');
  const deviceKey = personalSettingsKey(device);
  const deviceReading = view.queries.getQueryData(deviceKey);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  endpoint.answerLocal('me.settings.update', async () => {
    reached.resolve();
    await release.promise;
    return endpoint.stateAnswer('cloud_unreachable');
  });
  act(() => {
    view.current().set('dark');
  });
  await reached.promise;

  view.queries.setQueryData(SIGNED_IN_SESSION_KEY, {
    status: 'signed-in',
    account: ACCOUNT,
  } satisfies SessionAnswer);
  view.showPlace(place);
  await expectReading(view, 'appearance.theme', 'light');
  const requestsAtSignIn = endpoint.requests.length;
  expect(view.queries.getQueryData(deviceKey)).toBe(deviceReading);
  release.resolve();

  const [write] = view.queries.getMutationCache().getAll();
  await vi.waitFor(() => expect(write?.state.status).toBe('error'));
  const error = write?.state.error;
  expect(error instanceof SettingsWriteError && error.failure).toEqual({ kind: 'superseded' });
  expect(endpoint.requests).toHaveLength(requestsAtSignIn);
  expect(view.queries.getQueryData(deviceKey)).toBe(deviceReading);
  expect(view.queries.getQueryData(personalSettingsKey(place))).toMatchObject({
    settings: { 'appearance.theme': { value: 'light' } },
  });
});

test('an unanswered change that a read then holds ends saved and is told to the other tabs', async () => {
  const { place, fake } = await host('web');
  const view = mount(place);
  const published = publishedChanges();
  await expectReading(view, 'appearance.theme', 'light');
  fake.failNext('me.settings.update', { answer: 'none', applied: true });
  act(() => {
    view.current().set('dark');
  });
  await expectReading(view, 'appearance.theme', 'dark');
  await writesFinished(view, 1);
  expect(view.current().status).toBe('idle');
  await vi.waitFor(() => expect(published).toEqual([{ changed: true }]));
  expect(view.queries.getQueryData(personalSettingsKey(place))).toMatchObject({
    settings: { 'appearance.theme': { value: 'dark' } },
  });
  expect(fake.requests.filter(({ operation }) => operation === 'me.settings.get')).toHaveLength(2);
});

test('an unanswered change that a read then does not hold ends unsaved', async () => {
  const { place, endpoint } = await host('desktop');
  const view = mount(place);
  await expectReading(view, 'appearance.theme', 'light');
  endpoint?.answerLocal('me.settings.update', async () => {
    throw new TypeError('The request was lost');
  });
  act(() => {
    view.current().set('dark');
  });
  await vi.waitFor(() => expect(view.current().status).toBe('not-saved'));
  expect(view.current().failure).toEqual({ kind: 'unanswered' });
  await expectReading(view, 'appearance.theme', 'light');
});

test('an unknown value or name does not discard another personal setting that this build understands', async () => {
  const { place, endpoint } = await host('desktop');
  endpoint?.answerLocal('me.settings.get', () =>
    Response.json({
      settings: {
        'appearance.theme': {
          value: 'future-theme',
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
        'editor.wordWrap': {
          value: false,
          source: 'future-source',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
        'future.setting': {
          value: 'future-value',
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    }),
  );
  const view = mount(place);
  await expectReading(view, 'editor.wordWrap', false, 'future-source');
  expect(view.getByTestId('appearance.theme')).toHaveAttribute('data-has-entry', 'false');
});

test('a lost personal change stays unconfirmed through held web reads until the Cloud answers', async () => {
  const { place, fake } = await host('web');
  const view = mount(place);
  await expectReading(view, 'appearance.theme', 'light');
  const key = personalSettingsKey(place);
  fake.failNext('me.settings.update', { answer: 'none', applied: true });
  const liftHeldReads = fake.failEvery('me.settings.get', { answer: 'none', applied: false });
  act(() => {
    view.current().set('dark');
  });
  await vi.waitFor(() => expect(view.current().failure).toEqual({ kind: 'unanswered' }));
  await act(async () => {
    await view.queries.refetchQueries({ queryKey: key, exact: true });
  });
  expect(view.queries.getQueryData<PersonalSettingsReading>(key)?.cloudUnreachable).toBeDefined();
  await expectReading(view, 'appearance.theme', 'light', 'chosen', false);
  expect(view.current().status).toBe('unconfirmed');
  liftHeldReads();
  await act(async () => {
    await view.queries.refetchQueries({ queryKey: key, exact: true });
  });
  await expectReading(view, 'appearance.theme', 'dark');
  await vi.waitFor(() => expect(view.current().status).toBe('idle'));
});
