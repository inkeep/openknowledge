import {
  type ApplyIntent,
  buildConnectionsView,
  executePlan,
  type HostSnapshot,
  planIntents,
} from '@inkeep/openknowledge-core/agent-registry';
import { screen, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { intentsForParts } from '@/components/settings/AgentConnectionDialogs';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import {
  connectionAnswer,
  connectionFor,
  connectionSnapshot,
} from './agent-connections.test-helper';
import type { ConnectToolDialogProps } from './ConnectToolDialog';
import { ConnectToolDialog } from './ConnectToolDialog';

reduceMotionInThisFile();

beforeEach(() => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' } });
  return () => vi.unstubAllGlobals();
});

function plannedWriter(snapshot: HostSnapshot, requests: ApplyIntent[][]) {
  const connection = connectionFor(snapshot);
  const view = buildConnectionsView(snapshot);
  const onSave: ConnectToolDialogProps['onSave'] = async (parts, alsoRemove) => {
    const intents = intentsForParts(connection, parts, alsoRemove);
    requests.push(intents);
    const plan = planIntents(intents, view);
    return plan.conflicts.length === 0
      ? connectionAnswer(snapshot)
      : {
          ...connectionAnswer(snapshot),
          ok: false,
          report: { actions: [], conflicts: [...plan.conflicts], withheld: [...plan.withheld] },
        };
  };
  return { connection, onSave };
}

function ControlledDialog({ save }: { readonly save: ConnectToolDialogProps['onSave'] }) {
  const [open, setOpen] = useState(true);
  return (
    <ConnectToolDialog
      connection={connectionFor(connectionSnapshot())}
      open={open}
      onOpenChange={setOpen}
      onSave={save}
    />
  );
}

const BACK = '{Shift>}{Tab}{/Shift}';

async function tipReachedFrom(
  h: ReturnType<typeof mountSettingsSection>,
  checkbox: HTMLElement,
  keys: string,
) {
  checkbox.focus();
  await h.user.keyboard(keys);
  const tip = document.activeElement;
  if (!(tip instanceof HTMLElement)) throw new Error('the keyboard reached no element');
  return tip;
}

test('a first setup opens with both parts ticked for this computer, and unticking one saves only the other', async () => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' }, platform: 'darwin' });
  const snapshot = connectionSnapshot();
  const connection = connectionFor(snapshot);
  const intents: ApplyIntent[][] = [];
  const h = mountSettingsSection(() => (
    <ControlledDialog
      save={async (parts, alsoRemove) => {
        intents.push(intentsForParts(connection, parts, alsoRemove));
        return connectionAnswer(snapshot);
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog', { name: 'Codex' });
  expect(dialog).toHaveAccessibleDescription(
    'Choose what OpenKnowledge sets up for Codex in the terminal, IDE and ChatGPT app.',
  );
  const device = within(dialog).getByRole('group', { name: 'This Mac' });
  const mcp = within(device).getByRole('checkbox', { name: 'Global MCP server' });
  const skill = within(device).getByRole('checkbox', { name: 'Skill' });
  expect(mcp).toBeChecked();
  expect(skill).toBeChecked();
  expect(within(dialog).getAllByRole('checkbox')).toHaveLength(2);
  await h.user.click(mcp);
  expect(skill).toBeChecked();
  await h.user.click(within(dialog).getByRole('button', { name: 'Save' }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(intents).toEqual([
    [{ satisfierId: connection.cells.discoverySkill?.satisfierId, desired: 'present' }],
  ]);
});

test('a failed save stays visible until a later refusal replaces it, and editing clears the refusal', async () => {
  const snapshot = connectionSnapshot();
  let attempts = 0;
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      validateSave={() => (attempts > 0 ? 'Choose a different setup.' : null)}
      onSave={async () => {
        attempts++;
        return { ...connectionAnswer(snapshot), ok: false, error: 'disk full' };
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save' }));
  expect((await within(dialog).findByRole('alert')).textContent).toContain('disk full');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save' }));
  expect(within(dialog).getByRole('alert').textContent).toBe('Choose a different setup.');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  expect(within(dialog).queryByRole('alert')).toBeNull();
  expect(attempts).toBe(1);
});

test('switching a shared Skill names both apps and the affected tool before consent', async () => {
  vi.stubGlobal('okDesktop', undefined);
  const snapshot = connectionSnapshot(['codex', 'openclaw'], {
    'codex/mcp/user/config-entry': { state: 'satisfied' },
    'codex/skill/user/skill-bundle-copy': {
      state: 'drifted',
      skillSource: { edition: 'OpenKnowledge', target: 'OpenKnowledge Beta', edited: false },
      sharedWith: ['openclaw'],
    },
  });
  const requests: ApplyIntent[][] = [];
  const { connection, onSave } = plannedWriter(snapshot, requests);
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connection}
      open
      onOpenChange={() => {}}
      onSave={onSave}
      isInstalled={(id) => snapshot.detection.detected.includes(id)}
    />
  ));
  const dialog = within(await screen.findByRole('dialog'));
  const skill = dialog.getByRole('checkbox', { name: 'Skill' });
  expect(skill).not.toBeChecked();
  expect(skill).toHaveAccessibleDescription(
    /OpenKnowledge set this up\. Turning it on moves it to OpenKnowledge Beta\. This folder is also OpenClaw's\./,
  );
  await h.user.click(skill);
  await h.user.click(dialog.getByRole('button', { name: 'Replace and save' }));
  expect(requests).toEqual([
    [{ satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'present' }],
  ]);
});

test('an edited Skill tells the user to move it aside before installing', async () => {
  vi.stubGlobal('okDesktop', { cliCommandName: 'openknowledge-beta' });
  const snapshot = connectionSnapshot(['codex'], {
    'codex/skill/user/skill-bundle-copy': {
      state: 'drifted',
      path: '~/.agents/skills/openknowledge/',
      skillSource: { edition: 'OpenKnowledge', target: 'OpenKnowledge Beta', edited: true },
    },
  });
  mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => connectionAnswer(snapshot)}
    />
  ));
  const dialog = within(await screen.findByRole('dialog'));
  const skill = dialog.getByRole('checkbox', { name: 'Skill' });
  expect(skill).toBeDisabled();
  expect(skill).not.toBeChecked();
  expect(skill).toHaveAccessibleDescription(
    /This entry changed after OpenKnowledge wrote it\. Move it aside before turning on Skill\./,
  );
  expect(dialog.getByText('~/.agents/skills/openknowledge/')).toBeVisible();
});

test('removing a shared Skill asks before removing the peer copy too', async () => {
  const snapshot = connectionSnapshot(['codex', 'openclaw'], {
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied', sharedWith: ['openclaw'] },
    'openclaw/skill/user/central-store-copy': { state: 'satisfied', sharedWith: ['codex'] },
  });
  const requests: ApplyIntent[][] = [];
  const { connection, onSave } = plannedWriter(snapshot, requests);
  const h = mountSettingsSection(() => (
    <ConnectToolDialog connection={connection} open onOpenChange={() => {}} onSave={onSave} />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  await h.user.click(within(dialog).getByRole('button', { name: 'Remove from Codex' }));
  expect(
    await within(dialog).findByText(/Removing it here removes it for OpenClaw too/),
  ).toBeVisible();
  expect(requests).toEqual([
    [{ satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' }],
  ]);
  await h.user.click(within(dialog).getByRole('button', { name: 'Remove for both' }));
  expect(requests).toHaveLength(2);
  expect(requests[1]).toHaveLength(2);
  expect(requests[1]).toEqual(
    expect.arrayContaining([
      { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
      { satisfierId: 'openclaw/skill/user/central-store-copy', desired: 'absent' },
    ]),
  );
});

function RememberingDialog({
  onOpen,
  held,
}: {
  readonly onOpen: () => void;
  readonly held?: Promise<void>;
}) {
  const [remember, setRemember] = useState(false);
  return (
    <ConnectToolDialog
      connection={connectionFor(connectionSnapshot())}
      open
      onOpenChange={() => {}}
      onSave={async () => {
        await held;
        return { kind: 'saved-not-ready', message: 'Saved, but not connected yet.' };
      }}
      alternateAction={{
        label: 'Open without setup',
        onClick: onOpen,
        preference: {
          checked: remember,
          label: 'Remember this choice',
          onCheckedChange: setRemember,
        },
      }}
    />
  );
}

function buttonLabels(dialog: HTMLElement): (string | null)[] {
  return within(dialog)
    .getAllByRole('button')
    .map((button) => button.textContent)
    .filter((label) => label !== '');
}

test('a handoff offers Open only once its save is not confirmed, and then no longer claims unsaved changes', async () => {
  let opened = false;
  const h = mountSettingsSection(() => (
    <RememberingDialog
      onOpen={() => {
        opened = true;
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  expect(buttonLabels(dialog)).toEqual(['Cancel', 'Save and open']);
  expect(within(dialog).getByRole('status').textContent).toBe('Unsaved changes');
  expect(within(dialog).queryByRole('checkbox', { name: 'Remember this choice' })).toBeNull();
  await h.user.click(within(dialog).getByRole('button', { name: 'Save and open' }));
  expect(await within(dialog).findByText('Saved, but not connected yet.')).toBeVisible();
  expect(buttonLabels(dialog)).toEqual(['Cancel', 'Open without setup', 'Save and open']);
  expect(within(dialog).queryByText('Unsaved changes')).toBeNull();
  expect(within(dialog).getByRole('checkbox', { name: 'Remember this choice' })).toBeVisible();
  await h.user.click(within(dialog).getByRole('button', { name: 'Open without setup' }));
  expect(opened).toBe(true);
});

test('an unconfirmed save answered after its rows were unticked offers one Open and the recheck', async () => {
  const held = Promise.withResolvers<void>();
  const h = mountSettingsSection(() => <RememberingDialog held={held.promise} onOpen={() => {}} />);
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save and open' }));
  await within(dialog).findByRole('button', { name: 'Saving' });
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Global MCP server' }));
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  held.resolve();
  expect(await within(dialog).findByText('Saved, but not connected yet.')).toBeVisible();
  expect(buttonLabels(dialog)).toEqual(['Cancel', 'Open without setup', 'Save and open']);
});

test('Save in Settings stays reachable but refuses with a reason when nothing changed', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'satisfied' },
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  let saves = 0;
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => {
        saves += 1;
        return connectionAnswer(snapshot);
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  const save = within(dialog).getByRole('button', { name: 'Save' });
  expect(save).toHaveAttribute('aria-disabled', 'true');
  expect(save).toHaveAccessibleDescription('No changes to save');
  expect(within(dialog).getByRole('status').textContent).toBe('');
  await h.user.hover(save);
  expect(await screen.findByRole('tooltip')).toHaveTextContent('No changes to save');
  save.focus();
  await h.user.keyboard('{Enter}');
  expect(saves).toBe(0);
});

function partReason(alert: HTMLElement, part: string): string {
  const title = within(alert).getByText(part);
  const row = title.parentElement;
  if (row === null) throw new Error(`no row holds ${part}`);
  return row.textContent ?? '';
}

const MAIN_FAILURE = 'Some AI tool connections could not be changed.';

test.each([
  [
    'file-not-plain-json',
    'declined',
    'OpenKnowledge left this file alone because it can only edit plain JSON. OpenClaw also accepts other forms, so the file may be fine. Its setup guide has the manual steps.',
  ],
  [
    'file-too-large',
    'declined',
    "OpenKnowledge left this file alone because it is larger than 10 MB. The agent's setup guide has the manual steps.",
  ],
] as const)(
  'a %s report names the failed part and its reason',
  async (errorId, action, message) => {
    const snapshot = connectionSnapshot();
    const connection = connectionFor(snapshot);
    const view = buildConnectionsView(snapshot);
    const h = mountSettingsSection(() => (
      <ConnectToolDialog
        connection={connection}
        open
        onOpenChange={() => {}}
        onSave={async (parts, alsoRemove) => ({
          ...connectionAnswer(snapshot),
          ok: false,
          error: MAIN_FAILURE,
          report: await executePlan(
            planIntents(intentsForParts(connection, parts, alsoRemove), view),
            (step) => (step.piece === 'mcp' ? { action, errorId } : { action: 'written' }),
          ),
        })}
      />
    ));
    const dialog = await screen.findByRole('dialog');
    await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
    await h.user.click(within(dialog).getByRole('button', { name: 'Save' }));
    const alert = await within(dialog).findByRole('alert');
    expect(partReason(alert, 'Global MCP server')).toContain(message);
  },
);

test('each part that could not be written names the tool and its own file, with the error behind Show details', async () => {
  const snapshot = connectionSnapshot();
  const connection = connectionFor(snapshot);
  const view = buildConnectionsView(snapshot);
  const failed = {
    'Global MCP server': {
      satisfierId: 'codex/mcp/user/config-entry',
      path: '/home/alice/.codex/config.toml',
      detail: 'EACCES: permission denied',
    },
    Skill: {
      satisfierId: 'codex/skill/user/skill-bundle-copy',
      path: '/home/alice/.agents/skills/openknowledge/SKILL.md',
      detail: 'ENOSPC: no space left on device',
    },
  };
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connection}
      open
      onOpenChange={() => {}}
      onSave={async (parts, alsoRemove) => ({
        ...connectionAnswer(snapshot),
        ok: false,
        error: MAIN_FAILURE,
        failures: [failed.Skill, failed['Global MCP server']],
        report: await executePlan(
          planIntents(intentsForParts(connection, parts, alsoRemove), view),
          () => ({ action: 'failed', errorId: 'write-failed' }),
        ),
      })}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save' }));
  const alert = await within(dialog).findByRole('alert');
  for (const [part, { path }] of Object.entries(failed))
    expect(partReason(alert, part)).toBe(
      `${part}OpenKnowledge couldn't change this file for Codex.${path}`,
    );
  expect(within(alert).queryByRole('button')).toBeNull();
  const causes = within(dialog).getByText(
    (_, element) =>
      element?.textContent ===
      `Global MCP server\n${failed['Global MCP server'].detail}\n\nSkill\n${failed.Skill.detail}`,
  );
  expect(causes).not.toBeVisible();
  await h.user.click(within(dialog).getByRole('button', { name: 'Show details' }));
  expect(causes).toBeVisible();
});

test('one failed save lists each failed part with its own reason', async () => {
  const snapshot = connectionSnapshot();
  const connection = connectionFor(snapshot);
  const view = buildConnectionsView(snapshot);
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connection}
      open
      onOpenChange={() => {}}
      onSave={async (parts, alsoRemove) => ({
        ...connectionAnswer(snapshot),
        ok: false,
        error: MAIN_FAILURE,
        report: await executePlan(
          planIntents(intentsForParts(connection, parts, alsoRemove), view),
          (step) =>
            step.piece === 'mcp'
              ? { action: 'declined', errorId: 'write-declined' }
              : { action: 'failed', errorId: 'write-failed' },
        ),
      })}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save' }));
  const alert = await within(dialog).findByRole('alert');
  const mcpReason = partReason(alert, 'Global MCP server');
  expect(mcpReason).toContain('left this file alone because it could not parse it safely');
  expect(mcpReason).not.toContain('Writing this file failed.');
  const skillReason = partReason(alert, 'Skill');
  expect(skillReason).toContain(
    'Writing this file failed. Check the OpenKnowledge log for the reason.',
  );
  expect(skillReason).not.toContain('could not parse it safely');
  expect(within(alert).queryByText(MAIN_FAILURE)).toBeNull();
});

test('Skill shared only with an uninstalled peer can be turned off', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied', sharedWith: ['openclaw'] },
    'openclaw/skill/user/central-store-copy': { state: 'satisfied', sharedWith: ['codex'] },
  });
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      isInstalled={(id) => id === 'codex'}
      onSave={async () => connectionAnswer(snapshot)}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  const skill = within(dialog).getByRole('checkbox', { name: 'Skill' });
  expect(skill).toBeChecked();
  expect(within(dialog).queryByText(/shared with|folder is also/)).toBeNull();
  await h.user.click(skill);
  expect(skill).not.toBeChecked();
  expect(within(dialog).getByRole('button', { name: 'Remove from Codex' })).toBeEnabled();
});

test('Escape closes a part tip before closing the dialog and keeps the draft', async () => {
  const h = mountSettingsSection(() => (
    <ControlledDialog save={async () => connectionAnswer(connectionSnapshot())} />
  ));
  const dialog = await screen.findByRole('dialog');
  const skill = within(dialog).getByRole('checkbox', { name: 'Skill' });
  await h.user.click(skill);
  await h.user.keyboard('{Tab}');
  expect(document.activeElement).toHaveAccessibleName('More information about Skill');
  const tip = await screen.findByText('Installs the OpenKnowledge Skill for this agent.');
  await h.user.keyboard('{Escape}');
  await vi.waitFor(() => expect(tip.isConnected).toBe(false));
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(skill).not.toBeChecked();
  await h.user.keyboard('{Escape}');
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('a running save holds the dialog open and its button on Saving until the answer, after its rows are unticked and Escape', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<ConnectToolDialogProps['onSave']>>>();
  const h = mountSettingsSection(() => <ControlledDialog save={() => pending.promise} />);
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save' }));
  await within(dialog).findByRole('button', { name: 'Saving' });
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Global MCP server' }));
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  await h.user.keyboard('{Escape}');
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(within(dialog).getByRole('button', { name: 'Saving' })).toBeDisabled();
  pending.resolve(connectionAnswer(connectionSnapshot()));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('a save that breaks off says why and keeps the choices, with focus still on Save', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<ConnectToolDialogProps['onSave']>>>();
  const h = mountSettingsSection(() => <ControlledDialog save={() => pending.promise} />);
  const dialog = await screen.findByRole('dialog');
  const save = within(dialog).getByRole('button', { name: 'Save' });
  await h.user.click(save);
  await within(dialog).findByRole('button', { name: 'Saving' });
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  expect(save).toHaveFocus();
  pending.reject(new Error('desktop bridge closed'));
  expect((await within(dialog).findByRole('alert')).textContent).toContain('desktop bridge closed');
  expect(save).toHaveFocus();
  expect(within(dialog).getByRole('checkbox', { name: 'Skill' })).toBeChecked();
  expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled();
});

test('an entry OpenKnowledge did not write starts unticked and says that ticking it replaces it, or that it cannot be replaced', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'foreign-replaceable' },
    'codex/skill/user/skill-bundle-copy': { state: 'foreign' },
  });
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => connectionAnswer(snapshot)}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  const mcp = within(dialog).getByRole('checkbox', { name: 'Global MCP server' });
  expect(mcp).toBeEnabled();
  expect(mcp).not.toBeChecked();
  expect(mcp).toHaveAccessibleDescription(/Turning it on replaces it\./);
  const skill = within(dialog).getByRole('checkbox', { name: 'Skill' });
  expect(skill).toBeDisabled();
  expect(skill).toHaveAccessibleDescription(/cannot safely replace it in this file's format/);
  const tip = await tipReachedFrom(h, mcp, '{Tab}');
  expect(tip).toHaveAccessibleName('Why Global MCP server needs attention');
  expect(
    await screen.findByText(
      'Replaces the existing OpenKnowledge entry in this file. Other servers in the file are left alone.',
    ),
  ).toBeVisible();
});

test('a missing config file leaves its part disabled and explains how to create it', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'structural-na' },
  });
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => connectionAnswer(snapshot)}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('checkbox', { name: 'Global MCP server' })).toBeDisabled();
  const tip = await tipReachedFrom(
    h,
    within(dialog).getByRole('checkbox', { name: 'Skill' }),
    BACK,
  );
  expect(tip).toHaveAccessibleName('More information about Global MCP server');
  expect(
    await screen.findByText(
      'This agent has no file of this kind on this device yet. You can turn this on once the agent has been opened.',
    ),
  ).toBeVisible();
});

test('a shared setup with several tools widens removal only after Remove for all', async () => {
  const snapshot = connectionSnapshot(['codex', 'copilot', 'openclaw'], {
    'codex/skill/user/skill-bundle-copy': {
      state: 'satisfied',
      sharedWith: ['copilot', 'openclaw'],
    },
    'copilot/skill/user/skill-bundle-copy': {
      state: 'satisfied',
      sharedWith: ['codex', 'openclaw'],
    },
    'openclaw/skill/user/central-store-copy': {
      state: 'satisfied',
      sharedWith: ['codex', 'copilot'],
    },
  });
  const requests: ApplyIntent[][] = [];
  const { connection, onSave } = plannedWriter(snapshot, requests);
  const h = mountSettingsSection(() => (
    <ConnectToolDialog connection={connection} open onOpenChange={() => {}} onSave={onSave} />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Global MCP server' }));
  expect(within(dialog).getByRole('status').textContent).toBe('Unsaved changes');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save' }));
  const widen = await within(dialog).findByRole('button', { name: 'Remove for all' });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toHaveLength(2);
  expect(requests[0]).toEqual(
    expect.arrayContaining([
      { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
      { satisfierId: 'codex/mcp/user/config-entry', desired: 'present' },
    ]),
  );
  expect(
    within(dialog).getByText(/Removing it here removes it for GitHub Copilot and OpenClaw too/),
  ).toBeVisible();
  expect(
    within(dialog).getByText(
      /^Removes it for Codex, GitHub Copilot,? and OpenClaw\. 1 added · \d+ removed$/,
    ),
  ).toBeVisible();
  await h.user.click(widen);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toHaveLength(4);
  expect(requests[1]).toEqual(
    expect.arrayContaining([
      { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
      { satisfierId: 'codex/mcp/user/config-entry', desired: 'present' },
      { satisfierId: 'copilot/skill/user/skill-bundle-copy', desired: 'absent' },
      { satisfierId: 'openclaw/skill/user/central-store-copy', desired: 'absent' },
    ]),
  );
});
