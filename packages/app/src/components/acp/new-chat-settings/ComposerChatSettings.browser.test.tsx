import type {
  SessionConfigOption,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { StoredValues } from '@inkeep/openknowledge-core/settings';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { forgetAgentOffersForTests, rememberAgentOffer } from '@/lib/acp/agent-offers';
import type { RemoteModelCandidate } from '@/lib/acp/model-candidates';
import { personalSettingsStandIn } from '@/lib/data/clients/personal-settings-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { personalSettingsKey } from '@/settings/root/personal-settings';
import { type PersonalSettingsPlace, SettingsRoot } from '@/settings/root/settings-root';
import { TodaySettingsHost } from '@/settings/today/TodaySettingsHost';
import { renderWithI18n } from '../../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../../tests/foundation/theme-cases.test-helper';
import { ComposerChatSettings } from './ComposerChatSettings';

const modelCandidates: { current: readonly RemoteModelCandidate[] | undefined } = { current: [] };

vi.mock('@/lib/acp/model-candidates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/model-candidates')>()),
  useModelCandidates: () => modelCandidates.current ?? [],
  cachedModelCandidates: () => modelCandidates.current,
}));

withAppStylesheet();

const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;

type Offered = Pick<ThreadInfo, 'configOptions' | 'modes'>;

const EFFORT: SessionConfigOption = {
  id: 'effort',
  name: 'Effort',
  category: 'thought_level',
  type: 'select',
  currentValue: 'medium',
  options: [
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ],
};
const EFFORT_WITH_OWN_DEFAULT: SessionConfigOption = {
  id: 'effort',
  name: 'Effort',
  category: 'thought_level',
  type: 'select',
  currentValue: 'default',
  options: [
    { value: 'default', name: 'Default' },
    { value: 'high', name: 'High' },
  ],
};
const FAST: SessionConfigOption = {
  id: 'fast',
  name: 'Fast mode',
  description: 'Faster responses on supported models',
  category: 'model_config',
  type: 'boolean',
  currentValue: false,
};
const SPEED: SessionConfigOption = {
  id: 'fast-mode',
  name: 'Speed',
  category: 'speed',
  type: 'select',
  currentValue: 'fast',
  options: [
    { value: 'off', name: 'Standard' },
    { value: 'fast', name: 'Fast' },
  ],
};
const MODE: SessionConfigOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  currentValue: 'auto',
  options: [
    { value: 'auto', name: 'Auto' },
    { value: 'default', name: 'Manual' },
    { value: 'plan', name: 'Plan' },
  ],
};
const MODEL: SessionConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: 'sonnet',
  options: [
    { value: 'sonnet', name: 'Sonnet' },
    { value: 'opus', name: 'Opus' },
  ],
};
const WINDOWS: readonly RemoteModelCandidate[] = [
  { value: 'sonnet', label: 'Sonnet', contextChoices: [200_000, 1_000_000], context: null },
  { value: 'opus', label: 'Opus', contextChoices: [200_000], context: null },
];

beforeEach(() => {
  localStorage.clear();
  forgetAgentOffersForTests();
  modelCandidates.current = [];
});

afterEach(cleanup);

function rememberOffer(offered: Offered) {
  rememberAgentOffer({
    threadId: 'last-chat',
    agent: CLAUDE,
    title: 'Last chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 1,
    archived: false,
    ...offered,
  });
}

async function renderGear(offered: Offered | null, saved: StoredValues = {}) {
  if (offered !== null) rememberOffer(offered);
  const store = personalSettingsStandIn(saved);
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  const unused = async () => {
    throw new Error('The gear asks for no themes.');
  };
  const place: PersonalSettingsPlace = {
    person: 'device',
    client: {
      host: 'desktop',
      read: store.read,
      change: async (change) => {
        const answer = await store.change(
          new Request('http://settings.test/', { method: 'POST', body: JSON.stringify(change) }),
        );
        if (answer instanceof Response) throw new Error(`Refused: ${answer.status}`);
        return answer;
      },
      listThemes: unused,
      createTheme: unused,
      updateTheme: unused,
      deleteTheme: unused,
    },
  };
  queries.setQueryData(personalSettingsKey(place), await store.read());
  const view = renderWithI18n(
    <QueryClientProvider client={queries}>
      <SettingsRoot place={place}>
        <div className="p-40">
          <ComposerChatSettings agent={CLAUDE} />
        </div>
      </SettingsRoot>
    </QueryClientProvider>,
  );
  return {
    container: view.container,
    newChats: async () => (await store.read()).settings['agents.newChats'].value,
    savedElsewhere: async (settings: StoredValues) => {
      await store.set(settings);
      await queries.invalidateQueries();
    },
    breakSettingsFile: async (at: Parameters<typeof store.setUnreadable>[0]) => {
      store.setUnreadable(at);
      await queries.invalidateQueries();
    },
  };
}

const menu = () => page.getByTestId('create-chat-settings-menu');
const row = (name: RegExp) => menu().getByRole('menuitem', { name });
const choice = (name: string) => page.getByRole('menuitemradio', { name, exact: true });
const choiceNames = () =>
  page
    .getByRole('menuitemradio')
    .elements()
    .map((radio) => radio.textContent);
const largerContext = () => menu().getByTestId('agent-thread-larger-context');
const reset = () => menu().getByRole('menuitem', { name: "Reset to Claude Agent's defaults" });

async function openGear(): Promise<void> {
  await expect.element(menu()).not.toBeInTheDocument();
  await page.getByRole('button', { name: /^New Claude Agent chat settings — / }).click();
  await expect.element(menu()).toBeVisible();
}

async function pick(name: RegExp, value: string): Promise<void> {
  await openGear();
  await expect.element(row(name)).toBeEnabled();
  row(name).element().focus();
  await userEvent.keyboard('{ArrowRight}');
  await choice(value).click();
  await expect.element(menu()).not.toBeInTheDocument();
}

async function moveFocusByKeys(key: string, ...stops: readonly Locator[]): Promise<void> {
  await expect.poll(() => menu().element().contains(document.activeElement)).toBe(true);
  for (const stop of stops) {
    await userEvent.keyboard(key);
    await expect.element(stop).toHaveFocus();
  }
}

test('does not show for an agent that has not run a chat on this computer', async () => {
  const { container } = await renderGear(null);
  expect(container.querySelector('button')).toBeNull();
});

test.each([
  { editor: 'the local browser editor, which keeps no personal settings', buttons: 0 },
  { editor: 'a window whose account is not known yet', buttons: 1 },
])('shows $buttons settings buttons in $editor', async ({ editor, buttons }) => {
  rememberOffer({ configOptions: [EFFORT] });
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  const box = (
    <>
      <ComposerChatSettings agent={CLAUDE} />
      <p>Message box</p>
    </>
  );
  renderWithI18n(
    <QueryClientProvider client={queries}>
      {editor.startsWith('the local browser editor') ? (
        <TodaySettingsHost>{box}</TodaySettingsHost>
      ) : (
        <SettingsRoot place={null}>{box}</SettingsRoot>
      )}
    </QueryClientProvider>,
  );

  await expect.element(page.getByText('Message box')).toBeVisible();
  expect(
    page.getByRole('button', { name: /^New Claude Agent chat settings/ }).elements(),
  ).toHaveLength(buttons);
});

test("lists the choices from the agent's last chat here, without description text under any row", async () => {
  await renderGear({ configOptions: [EFFORT, FAST] });

  await openGear();
  const effort = menu().getByTestId('agent-thread-config-effort');
  const fast = menu().getByTestId('agent-thread-config-fast');
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  await moveFocusByKeys('{ArrowDown}', effort, fast);
  await expect.element(fast).toHaveAccessibleDescription('Faster responses on supported models');
  await expect.element(reset()).not.toBeInTheDocument();
  expect(menu().element().textContent).not.toContain('chats start with');
});

test("an agent's own Default choice is listed once, as the gear's Default", async () => {
  await renderGear({ configOptions: [EFFORT_WITH_OWN_DEFAULT] });

  await openGear();
  await row(/^Effort\b/).click();
  await expect.element(choice('High')).toBeVisible();
  expect(choiceNames()).toEqual(['Default', 'High']);
});

test("a saved default mode or value shows the agent's own choice it names, and a saved value that means the agent default shows the gear's Default", async () => {
  await renderGear(
    { configOptions: [MODE, EFFORT_WITH_OWN_DEFAULT] },
    {
      'agents.newChats': {
        'claude-acp': { configOptions: { mode: 'default', effort: 'default' } },
      },
    },
  );

  await openGear();
  await expect
    .element(menu().getByTestId('agent-thread-config-mode'))
    .toHaveTextContent('ModeManual');
  await moveFocusByKeys('{ArrowUp}', reset());
  await expect
    .element(reset())
    .toHaveAccessibleDescription('New Claude Agent chats start with Manual.');
  await row(/^Mode\b/).click();
  await expect.element(choice('Manual')).toHaveAttribute('aria-checked', 'true');
  await expect.element(choice('Default')).toHaveAttribute('aria-checked', 'false');
  await userEvent.keyboard('{Escape}');
  await expect.element(choice('Manual')).not.toBeInTheDocument();

  await expect
    .element(menu().getByTestId('agent-thread-config-effort'))
    .toHaveTextContent('EffortDefault');
  await row(/^Effort\b/).click();
  await expect.element(choice('High')).toBeVisible();
  expect(choiceNames()).toEqual(['Default', 'High']);
  await expect.element(choice('Default')).toHaveAttribute('aria-checked', 'true');
});

test.each([
  { saved: 'claude-opus-5-6', name: 'Opus 5.6', button: 'Opus 5.6', ticked: 'Opus 5.6' },
  {
    saved: 'claude-opus-5-6[1m]',
    name: 'claude-opus-5-6[1m]',
    button: 'Opus 5.6 (1M context)',
    ticked: 'Opus 5.6 (1M context)',
  },
  {
    saved: 'claude-fable-5-2',
    name: 'Fable 5.2',
    button: 'Default (recommended)',
    ticked: 'Default (recommended)',
  },
  {
    saved: 'claude-opus-4-1',
    name: 'Opus 4.1',
    button: 'Default (recommended)',
    ticked: 'Default',
  },
])(
  'with $saved saved, the button says $button, the menu ticks $ticked and Reset speaks of $name',
  async ({ saved, name, button, ticked }) => {
    const models: SessionConfigOption = {
      ...MODEL,
      type: 'select',
      currentValue: 'sonnet',
      options: [
        { value: 'default', name: 'Default (recommended)', description: 'Fable 5.2' },
        { value: 'opus', name: 'Opus 5.6' },
        { value: 'opus[1m]', name: 'Opus 5.6 (1M context)' },
        { value: 'sonnet', name: 'Sonnet 5.6' },
      ],
    };
    await renderGear(
      { configOptions: [models] },
      { 'agents.newChats': { 'claude-acp': { configOptions: { model: saved } } } },
    );

    await expect
      .element(page.getByTestId('create-chat-settings'))
      .toHaveAccessibleName(`New Claude Agent chat settings — ${button}`);
    await openGear();
    await expect
      .element(reset())
      .toHaveAccessibleDescription(`New Claude Agent chats start with ${name}.`);
    await row(/^Model\b/).click();
    await expect.element(choice(ticked)).toHaveAttribute('aria-checked', 'true');
  },
);

test("a saved default session mode shows the agent's own mode it names", async () => {
  await renderGear(
    {
      configOptions: null,
      modes: {
        currentModeId: 'plan',
        availableModes: [
          { id: 'default', name: 'Manual' },
          { id: 'plan', name: 'Plan' },
          { id: 'yolo', name: 'Yolo' },
        ],
      },
    },
    { 'agents.newChats': { 'claude-acp': { mode: 'default' } } },
  );

  await openGear();
  const mode = menu().getByTestId('agent-thread-config-legacy-mode');
  await expect.element(mode).toHaveTextContent('Agent modeManual');
  await mode.click();
  await expect.element(choice('Manual')).toHaveAttribute('aria-checked', 'true');
  await expect.element(choice('Default')).toHaveAttribute('aria-checked', 'false');
});

test("an agent's own choice named Default is told apart from the gear's Default", async () => {
  await renderGear({
    configOptions: null,
    modes: {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default', description: 'Prompts for approval' },
        { id: 'plan', name: 'Plan' },
      ],
    },
  });

  await openGear();
  const mode = menu().getByTestId('agent-thread-config-legacy-mode');
  await mode.click();
  const agentsOwn = page.getByRole('menuitemradio', { name: 'Default (Claude Agent)' });
  await expect.element(agentsOwn).toBeVisible();
  expect(choiceNames()).toEqual(['Default', 'Default (Claude Agent)', 'Plan']);
  await agentsOwn.click();
  await expect.element(menu()).not.toBeInTheDocument();

  await openGear();
  await expect.element(mode).toHaveTextContent('Agent modeDefault (Claude Agent)');
});

test('Larger context window is offered once a model with a larger window is saved, and saving another model or none turns it off', async () => {
  modelCandidates.current = WINDOWS;
  await renderGear({ configOptions: [MODEL] });

  await openGear();
  await expect.element(row(/^Model\b/)).toBeVisible();
  await expect.element(largerContext()).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  await pick(/^Model\b/, 'Sonnet');
  await openGear();
  await moveFocusByKeys('{ArrowUp}', reset(), largerContext());
  await expect
    .element(largerContext().getByText('1M instead of 200k, for new chats'))
    .toBeVisible();
  await largerContext().click();
  await expect.element(largerContext()).toHaveAttribute('aria-checked', 'true');
  await userEvent.keyboard('{Escape}');
  await pick(/^Model\b/, 'Opus');
  await pick(/^Model\b/, 'Sonnet');
  await openGear();
  await expect.element(largerContext()).toHaveAttribute('aria-checked', 'false');

  await largerContext().click();
  await expect.element(largerContext()).toHaveAttribute('aria-checked', 'true');
  await userEvent.keyboard('{Escape}');
  await pick(/^Model\b/, 'Default');
  await openGear();
  await expect
    .element(menu().getByTestId('agent-thread-config-model'))
    .toHaveTextContent('ModelDefault');
  await expect.element(reset()).not.toBeInTheDocument();
});

test.for([
  {
    when: 'of an agent that lists no models turns a saved larger context window off',
    listed: [],
    saved: { configOptions: { model: 'opus' } },
  },
  {
    when: 'before the model list loads leaves a saved larger context window as it is',
    listed: undefined,
    saved: { configOptions: { model: 'opus' }, contextWindow: 'largest' },
  },
])('a model saved $when', async ({ listed, saved }) => {
  modelCandidates.current = listed;
  const { newChats } = await renderGear(
    { configOptions: [MODEL] },
    {
      'agents.newChats': {
        'claude-acp': { configOptions: { model: 'sonnet' }, contextWindow: 'largest' },
      },
    },
  );
  await openGear();
  await expect
    .element(menu().getByTestId('agent-thread-config-model'))
    .toHaveTextContent('ModelSonnet');
  await userEvent.keyboard('{Escape}');

  await pick(/^Model\b/, 'Opus');

  await expect.poll(newChats).toEqual({ 'claude-acp': saved });
});

test('shows the speed Codex lists beside the model until its standard one is picked', async () => {
  await renderGear(
    { configOptions: [MODEL, SPEED] },
    { 'agents.newChats': { 'claude-acp': { configOptions: { 'fast-mode': 'fast' } } } },
  );

  const speed = page.getByTestId('create-chat-settings-fast');
  await expect.element(speed).toHaveTextContent('Fast');
  await pick(/^Speed\b/, 'Standard');
  await expect.element(speed).not.toBeInTheDocument();
});

test('a settings file that breaks while the pointer is in the gear says which line to fix', async () => {
  const { breakSettingsFile } = await renderGear({ configOptions: [MODEL] });
  await openGear();
  const model = row(/^Model\b/);
  await model.hover();

  await breakSettingsFile({
    file: '/test/settings.yml',
    line: 7,
    column: 2,
    message: 'invalid YAML',
  });

  await expect.element(model).toBeDisabled();
  await expect
    .element(model)
    .toHaveAccessibleDescription(/^The defaults are in effect\. Fix line 7, column 2 of /);
});

const MEDIUM_SAVED = {
  'agents.newChats': { 'claude-acp': { configOptions: { effort: 'medium' } } },
} satisfies StoredValues;

async function framesPainted(): Promise<void> {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

test('a setting saved elsewhere moves no row under the pointer until the pointer leaves the menu', async () => {
  const { savedElsewhere } = await renderGear({ configOptions: [EFFORT, FAST] });

  await openGear();
  const effort = row(/^Effort\b/);
  await effort.hover();
  await expect.element(choice('High')).toBeVisible();
  choice('High').element().focus();
  await userEvent.keyboard('{ArrowLeft}');
  await expect.element(choice('High')).not.toBeInTheDocument();
  await expect.element(menu()).toBeVisible();

  const target = effort.element();
  const before = target.getBoundingClientRect();
  const at = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
  expect(target.contains(document.elementFromPoint(at.x, at.y))).toBe(true);
  await expect.element(reset()).not.toBeInTheDocument();
  await savedElsewhere(MEDIUM_SAVED);
  await expect.element(effort).toHaveTextContent('EffortMedium');
  await framesPainted();
  expect(target.contains(document.elementFromPoint(at.x, at.y))).toBe(true);
  await expect.element(reset()).not.toBeInTheDocument();

  const popup = menu().element();
  const outside = { x: 0, y: 0 };
  expect(popup.contains(document.elementFromPoint(outside.x, outside.y))).toBe(false);
  await userEvent.pointer({ coords: outside });
  expect(popup.matches(':hover')).toBe(false);
  await expect.element(popup).toBeVisible();
  await expect.element(reset()).toBeVisible();
  await expect.element(reset()).toBeEnabled();
});

test('a model with one context size saved elsewhere moves no row under the pointer and hides the sizes', async () => {
  modelCandidates.current = WINDOWS;
  const { savedElsewhere } = await renderGear(
    { configOptions: [MODEL] },
    { 'agents.newChats': { 'claude-acp': { configOptions: { model: 'sonnet' } } } },
  );
  await openGear();
  const sizes = largerContext().getByText('1M instead of 200k, for new chats');
  await expect.element(sizes).toBeVisible();
  await reset().hover();
  const target = reset().element();
  const top = target.getBoundingClientRect().top;

  await savedElsewhere({
    'agents.newChats': { 'claude-acp': { configOptions: { model: 'opus' } } },
  });
  await expect.element(row(/^Model\b/)).toHaveTextContent('ModelOpus');
  await expect.element(largerContext()).toHaveAttribute('aria-disabled', 'true');
  await framesPainted();
  expect(target.getBoundingClientRect().top).toBe(top);
  await expect.element(sizes).not.toBeVisible();
  await expect.element(largerContext()).not.toHaveAccessibleDescription();
});

test('a choice pressed while a setting saved elsewhere arrives is the one saved on release', async ({
  signal,
}) => {
  const { newChats, savedElsewhere } = await renderGear({ configOptions: [EFFORT, FAST] });

  await openGear();
  const effort = row(/^Effort\b/);
  await expect.element(effort).toBeEnabled();
  await effort.hover();
  await choice('High').hover();
  const radio = choice('High').element();
  const { x, y, width, height } = radio.getBoundingClientRect();
  const coords = { x: x + width / 2, y: y + height / 2 };
  const pressed = vi.fn();
  radio.addEventListener('pointerdown', pressed, { once: true });
  const pointerDown = userEvent.pointer({ coords, keys: '[MouseLeft>]' });
  let pointerUp: Promise<void> | undefined;
  const release = (position: typeof coords) =>
    (pointerUp ??= pointerDown.finally(() =>
      userEvent.pointer({ coords: position, keys: '[/MouseLeft]' }),
    ));
  onTestFinished(() => release({ x: 0, y: 0 }));
  await pointerDown;
  signal.throwIfAborted();
  expect(pressed).toHaveBeenCalledTimes(1);

  await savedElsewhere(MEDIUM_SAVED);
  await expect.element(effort).toHaveTextContent('EffortMedium');
  await framesPainted();
  signal.throwIfAborted();
  expect(radio.contains(document.elementFromPoint(coords.x, coords.y))).toBe(true);
  await release(coords);

  await expect.element(menu()).not.toBeInTheDocument();
  await expect.poll(newChats).toEqual({ 'claude-acp': { configOptions: { effort: 'high' } } });
});
