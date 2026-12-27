import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type {
  OkMcpWiringConfirmRequest,
  OkMcpWiringDetectedEditor,
  OkMcpWiringShowPayload,
} from '@/lib/desktop-bridge-types';
import type { McpConsentStore } from '@/lib/mcp-consent-store';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { McpConsentDialogBody } from './McpConsentDialogBody';
import { BaseToaster } from './ui/base-toast';

const EDITORS: readonly OkMcpWiringDetectedEditor[] = [
  {
    id: 'claude',
    label: 'Claude',
    willReplace: false,
    configPath: '~/.claude.json',
    entryLocator: 'mcpServers.openknowledge-cloud',
  },
  {
    id: 'cursor',
    label: 'Cursor',
    willReplace: false,
    configPath: '~/.cursor/mcp.json',
    entryLocator: 'mcpServers.openknowledge-cloud',
  },
];

const PAYLOAD: OkMcpWiringShowPayload = {
  origin: 'first-run',
  pathInstall: {
    commandName: 'openknowledge-cloud',
    shellDetected: true,
    rcFilesToTouch: ['~/.zshrc'],
    alreadyInstalled: false,
  },
  globalSkills: [
    {
      id: 'discovery',
      installed: false,
      skipped: [],
      name: 'open-knowledge-discovery',
      paths: ['~/.claude/skills/open-knowledge-discovery'],
    },
  ],
};

const PATH = 'mcp-consent-path-checkbox';
const SKILL = 'mcp-consent-skill-checkbox';
const MCP = 'mcp-consent-connect-checkbox';

async function renderCloudSetup(
  payload: OkMcpWiringShowPayload = PAYLOAD,
  refusals: string[] = [],
) {
  const confirms: OkMcpWiringConfirmRequest[] = [];
  const store: McpConsentStore = {
    confirm: async (request) => {
      confirms.push(request);
      const error = refusals.shift();
      return error === undefined ? { ok: true } : { ok: false, error };
    },
    detectedEditors: async () => ({ editors: EDITORS, globalSkills: payload.globalSkills }),
    dismiss: () => {},
    getSnapshot: () => payload,
    install: () => undefined,
    signalReady: () => {},
    showIconAndStartAtLoginNotApplied: async () => null,
    waitForPage: () => () => {},
    skip: async () => ({ ok: true }),
    subscribe: () => () => {},
  };
  renderWithI18n(
    <McpConsentDialogBody
      payload={payload}
      store={store}
      toast={{ error: () => {}, warning: () => {}, message: () => {} }}
    />,
  );
  await expect.element(page.getByText('Checking your AI tools…')).not.toBeInTheDocument();
  return confirms;
}

beforeEach(() => {
  (window as unknown as { okDesktop: unknown }).okDesktop = { config: { mcpLauncher: 'cloud' } };
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  delete (window as unknown as { okDesktop?: unknown }).okDesktop;
});

test('Cloud first run leaves the MCP box unticked and the Skill ticked, and Finish setup writes the skill but no MCP entry', async () => {
  const confirms = await renderCloudSetup();

  expect(screen.getByTestId(PATH)).toBeChecked();
  expect(screen.getByTestId(MCP)).not.toBeChecked();
  expect(screen.getByTestId(SKILL)).toBeChecked();

  await userEvent.click(screen.getByTestId('mcp-consent-add'));
  await waitFor(() =>
    expect(confirms).toEqual([{ editorIds: [], pathInstall: true, skills: ['discovery'] }]),
  );
});

test('reopening setup leaves the terminal command off until selected again', async () => {
  const confirms = await renderCloudSetup({ ...PAYLOAD, origin: 'reconfigure' });
  expect(screen.getByTestId(PATH)).not.toBeChecked();
  await userEvent.click(screen.getByTestId(PATH));
  await page.getByTestId('mcp-consent-add').click();
  expect(confirms[0]?.pathInstall).toBe(true);
});

test('finishing setup leaves an untouched terminal command alone but sends an explicit withdrawal on retry', async () => {
  const confirms = await renderCloudSetup({ ...PAYLOAD, origin: 'reconfigure' }, [
    'MCP write failed',
    'MCP write failed',
  ]);
  const command = page.getByTestId(PATH);
  const finish = page.getByTestId('mcp-consent-add');

  await expect.element(command).not.toBeChecked();
  await finish.click();
  await expect.element(command).toBeEnabled();
  await command.click();
  await finish.click();
  await expect.element(command).toBeEnabled();
  await command.click();
  await finish.click();
  expect(confirms.map((request) => request.pathInstall)).toEqual([undefined, true, false]);
});

test('reopening setup keeps an enabled command that needs repair selected until it is unticked', async () => {
  const confirms = await renderCloudSetup(
    {
      ...PAYLOAD,
      origin: 'reconfigure',
      pathInstall: { ...PAYLOAD.pathInstall, needsRepair: true },
    },
    ['MCP write failed'],
  );
  const command = page.getByTestId(PATH);
  const finish = page.getByTestId('mcp-consent-add');

  await expect.element(command).toBeChecked();
  await finish.click();
  await expect.element(command).toBeEnabled();
  await command.click();
  await expect.element(command).not.toBeChecked();
  await finish.click();
  expect(confirms.map((request) => request.pathInstall)).toEqual([true, false]);
});

test('reopening setup without an installed Skill starts unchecked and allows installing it', async () => {
  const confirms = await renderCloudSetup({ ...PAYLOAD, origin: 'reconfigure' });
  const skill = page.getByTestId(SKILL);
  expect(skill.element()).not.toBeChecked();
  await skill.click();
  await page.getByTestId('mcp-consent-add').click();
  expect(confirms).toEqual([
    { editorIds: ['claude', 'cursor'], pathInstall: undefined, skills: ['discovery'] },
  ]);
});

test('reopening setup without an installed Skill and finishing for another option leaves the Skill alone', async () => {
  const confirms = await renderCloudSetup({ ...PAYLOAD, origin: 'reconfigure' });

  await userEvent.click(screen.getByTestId(MCP));
  expect(screen.getByTestId(SKILL)).not.toBeChecked();
  await page.getByTestId('mcp-consent-add').click();
  expect(confirms).toEqual([{ editorIds: [], pathInstall: undefined, skills: undefined }]);
});

test('unticking the Skill after a refused Finish that ticked it asks to remove it', async () => {
  const confirms = await renderCloudSetup({ ...PAYLOAD, origin: 'reconfigure' }, [
    'MCP write failed',
  ]);

  await userEvent.click(screen.getByTestId(SKILL));
  await page.getByTestId('mcp-consent-add').click();
  await expect.element(page.getByTestId(SKILL)).toBeEnabled();
  await userEvent.click(screen.getByTestId(SKILL));
  await page.getByTestId('mcp-consent-add').click();
  expect(confirms.map((request) => request.skills)).toEqual([['discovery'], []]);
});

test('reopening setup with the Skill installed allows explicitly removing it', async () => {
  const confirms = await renderCloudSetup({
    ...PAYLOAD,
    origin: 'reconfigure',
    globalSkills: PAYLOAD.globalSkills.map((skill) => ({ ...skill, installed: true })),
  });

  expect(screen.getByTestId(PATH)).not.toBeChecked();
  expect(screen.getByTestId(MCP)).toBeChecked();
  expect(screen.getByTestId(SKILL)).toBeChecked();

  await userEvent.click(screen.getByTestId(MCP));
  await userEvent.click(screen.getByTestId(SKILL));
  expect(screen.getByTestId(PATH)).not.toBeChecked();
  expect(screen.getByTestId(MCP)).not.toBeChecked();
  expect(screen.getByTestId(SKILL)).not.toBeChecked();
  await page.getByTestId('mcp-consent-add').click();
  expect(confirms).toEqual([{ editorIds: [], pathInstall: undefined, skills: [] }]);
});

test('an unticked Finish that leaves edited copies in place names each folder as a path in a notice', async () => {
  const kept = ['~/.claude/skills/open-knowledge-discovery', '~/.agents/skills/openknowledge'];
  const payload: OkMcpWiringShowPayload = {
    ...PAYLOAD,
    origin: 'reconfigure',
    globalSkills: PAYLOAD.globalSkills.map((skill) => ({ ...skill, installed: true })),
  };
  const store: McpConsentStore = {
    confirm: async () => ({ ok: true, skillCopiesKept: kept }),
    detectedEditors: async () => ({ editors: EDITORS, globalSkills: payload.globalSkills }),
    dismiss: () => {},
    getSnapshot: () => payload,
    install: () => undefined,
    signalReady: () => {},
    showIconAndStartAtLoginNotApplied: async () => null,
    waitForPage: () => () => {},
    skip: async () => ({ ok: true }),
    subscribe: () => () => {},
  };
  renderWithI18n(
    <>
      <McpConsentDialogBody payload={payload} store={store} />
      <BaseToaster />
    </>,
  );

  await userEvent.click(screen.getByTestId(SKILL));
  await page.getByTestId('mcp-consent-add').click();

  const notices = within(screen.getByRole('region', { name: 'Notifications', hidden: true }));
  expect(
    await notices.findByText(
      'This skill was edited or installed by another OpenKnowledge app, so OpenKnowledge left it in place. Delete its folder yourself if you no longer want it.',
    ),
  ).toBeVisible();
  for (const folder of kept) {
    const path = notices.getByText(folder);
    expect(path).toBeVisible();
    expect(path.closest('code')).not.toBeNull();
  }
});

test('the Cloud MCP row names the detected AI tools', async () => {
  await renderCloudSetup();

  const names = within(screen.getByTestId('mcp-consent-connect-agents'))
    .getAllByRole('img')
    .map((icon) => icon.getAttribute('aria-label'));
  expect(names).toEqual(['Claude', 'Cursor']);
});

test('ticking MCP beside the ticked Skill writes both', async () => {
  const confirms = await renderCloudSetup();

  await userEvent.click(screen.getByTestId(MCP));
  expect(screen.getByTestId(MCP)).toBeChecked();
  expect(screen.getByTestId(SKILL)).toBeChecked();

  await userEvent.click(screen.getByTestId('mcp-consent-add'));
  await waitFor(() =>
    expect(confirms).toEqual([
      { editorIds: ['claude', 'cursor'], pathInstall: true, skills: ['discovery'] },
    ]),
  );
});

test.each([
  { case: 'no shell to add it to', shellDetected: false, alreadyInstalled: false },
  { case: 'it already installed', shellDetected: false, alreadyInstalled: true },
  { case: 'it already on PATH', shellDetected: true, alreadyInstalled: true },
])(
  'with the terminal command not actionable ($case), Finish setup with nothing ticked writes nothing',
  async ({ shellDetected, alreadyInstalled }) => {
    const confirms = await renderCloudSetup({
      ...PAYLOAD,
      pathInstall: { ...PAYLOAD.pathInstall, shellDetected, alreadyInstalled },
    });

    await userEvent.click(screen.getByTestId(SKILL));
    expect(screen.getByTestId(MCP)).not.toBeChecked();
    expect(screen.getByTestId(SKILL)).not.toBeChecked();

    await userEvent.click(screen.getByTestId('mcp-consent-add'));
    await waitFor(() =>
      expect(confirms).toEqual([{ editorIds: [], pathInstall: undefined, skills: [] }]),
    );
  },
);

test.each([
  {
    origin: 'first-run',
    leave: 'Skip for now',
    says: ['This can be configured in Settings > Agent connections'],
  },
  { origin: 'reconfigure', leave: 'Cancel', says: [] },
] as const)(
  '$leave after a failed Finish takes the failure away with setup',
  async ({ origin, leave, says }) => {
    let snapshot: OkMcpWiringShowPayload | null = { ...PAYLOAD, origin };
    const listeners = new Set<() => void>();
    const close = () => {
      snapshot = null;
      for (const listener of listeners) listener();
    };
    const store: McpConsentStore = {
      confirm: async () => ({ ok: false, error: 'EACCES', notSetUp: ['cursor'] }),
      detectedEditors: async () => ({ editors: EDITORS, globalSkills: PAYLOAD.globalSkills }),
      showIconAndStartAtLoginNotApplied: async () => null,
      waitForPage: () => () => {},
      dismiss: close,
      getSnapshot: () => snapshot,
      install: () => undefined,
      signalReady: () => {},
      skip: async () => {
        close();
        return { ok: true };
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    renderWithI18n(
      <>
        <McpConsentDialogBody store={store} />
        <BaseToaster />
      </>,
    );
    const notices = within(screen.getByRole('region', { name: 'Notifications', hidden: true }));
    await page.getByTestId('mcp-consent-add').click();
    expect(await notices.findByText("Couldn't set up: Cursor")).toBeInTheDocument();
    expect(notices.queryByText(/Press Finish setup/)).toBeNull();

    await page.getByRole('button', { name: leave }).click();

    await waitFor(() => expect(screen.queryByTestId('mcp-consent-add')).toBeNull());
    for (const message of says) expect(await notices.findByText(message)).toBeVisible();
    await waitFor(() => expect(notices.queryByText("Couldn't set up: Cursor")).toBeNull(), {
      timeout: 1000,
    });
  },
);
