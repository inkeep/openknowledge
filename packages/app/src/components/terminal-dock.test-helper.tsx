import { waitFor } from '@testing-library/react';
import { type ComponentProps, type ComponentType, Fragment, type ReactNode, useState } from 'react';
import { assert, expect } from 'vitest';
import { page } from 'vitest/browser';
import { PaneCard } from '@/components/ui/pane-card';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import type { OkDesktopBridge, OkPtyListEntry } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SessionsHost } from './SessionsHost';
import { survivingShell, terminalHost } from './terminal-panel.test-helper';

type Terminal = OkDesktopBridge['terminal'];
const EDITOR = 'The editor';

type HostProps = ComponentProps<typeof SessionsHost>;
type SurvivingTab = Omit<OkPtyListEntry, 'ptyId' | 'folder'> & { readonly screen?: string };

export async function terminalDockHost({
  survivors = [],
  ...answers
}: { readonly survivors?: readonly SurvivingTab[] } & Partial<Terminal> = {}) {
  const host = terminalHost();
  const kept: OkPtyListEntry[] = [];
  for (const { screen = '$ ', ...tab } of survivors)
    kept.push({ ...tab, ptyId: await survivingShell(host, screen), folder: '/brain' });
  const saves: Parameters<Terminal['setDockState']>[0][] = [];
  const meta: Parameters<Terminal['setMeta']>[] = [];
  Object.assign(host.terminal, {
    list: async () => (kept.length > 0 ? kept : host.list()),
    setDockState: async (save) => {
      saves.push(save);
      return { ok: true };
    },
    setMeta: (...update) => {
      meta.push(update);
    },
    ...answers,
  } satisfies Partial<Terminal>);
  return {
    ...host,
    meta,
    created: () => host.requests.create.slice(kept.length),
    saved: () => saves.findLast((save) => save.surface === 'terminal'),
    reload: (unload: () => void) => {
      const { kill } = host.terminal;
      host.terminal.kill = async () => {};
      unload();
      host.terminal.kill = kill;
    },
  };
}

type DockProps = Partial<
  Omit<
    HostProps,
    | 'bridge'
    | 'surface'
    | 'container'
    | 'isShowing'
    | 'agentsVisibilityRestoreSettled'
    | 'terminalPlacement'
    | 'terminalCapable'
    | 'onVisibleChange'
    | 'onRequestEditorFocus'
  >
> & {
  readonly place?: 'bottom' | 'right' | 'nowhere';
  readonly height?: number;
};

export function openDock({
  host,
  platform = 'darwin',
  members,
  wrapper: Wrapper = Fragment,
  ...first
}: {
  readonly host: Awaited<ReturnType<typeof terminalDockHost>>;
  readonly platform?: OkDesktopBridge['platform'];
  readonly members?: Partial<OkDesktopBridge>;
  readonly wrapper?: ComponentType<{ children: ReactNode }>;
} & DockProps) {
  const liveness: (boolean | undefined)[] = [];
  const visibility: unknown[][] = [];
  installDesktopBridgeStandIn({
    windowKind: 'main',
    otherMembers: {
      platform,
      terminal: host.terminal,
      config: { e2eSmoke: true } as OkDesktopBridge['config'],
      getPathForFile: () => null,
      editor: {
        notifyViewMenuStateChanged: ({ terminalLive }: { terminalLive?: boolean }) =>
          liveness.push(terminalLive),
      } as unknown as OkDesktopBridge['editor'],
      ...members,
    },
  });
  const installed = window.okDesktop;
  assert.isDefined(installed);
  const bridge: OkDesktopBridge = installed;

  function Dock({ place = 'bottom', height = 400, visible = true, ...props }: DockProps) {
    const [container, setContainer] = useState<HTMLDivElement | null>(null);
    const [editor, setEditor] = useState<HTMLInputElement | null>(null);
    return (
      <>
        <input ref={setEditor} aria-label={EDITOR} />
        {place === 'nowhere' ? null : (
          <PaneCard key={place} pane="terminal" style={{ width: 800, height }}>
            <div
              ref={setContainer}
              data-testid={`terminal-${place}`}
              hidden={!visible}
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
            />
          </PaneCard>
        )}
        <SessionsHost
          installedClis={{}}
          {...props}
          surface="terminal-dock"
          terminalPlacement={place === 'right' ? 'right' : 'bottom'}
          bridge={bridge}
          terminalCapable
          visible={visible}
          onVisibleChange={(...change) => visibility.push(change)}
          container={container}
          isShowing={visible && container !== null}
          onRequestEditorFocus={() => editor?.focus()}
        />
      </>
    );
  }

  let shown = first;
  const dock = () => (
    <Wrapper>
      <Dock {...shown} />
    </Wrapper>
  );
  const view = renderWithI18n(dock());
  const panels = () => [...document.querySelectorAll<HTMLElement>('[data-terminal-session]')];
  return {
    ...host,
    liveness,
    visibility,
    editor: page.getByRole('textbox', { name: EDITOR }),
    unmount: view.unmount,
    update: (next: DockProps) => {
      shown = { ...shown, ...next };
      view.rerender(dock());
    },
    tabs: () => tabLabels(),
    tab: (name: string) => page.getByRole('tab', { name, exact: true }),
    selected: () =>
      page.getByRole('tab', { selected: true }).query()?.querySelector('[data-tab-title]')
        ?.textContent ?? null,
    panels,
    terminals: () => panels().map((panel) => panel.querySelector('.xterm')),
    running: (count: number, wait?: { readonly timeout: number }) =>
      waitFor(
        () =>
          expect(document.querySelectorAll('[data-terminal-status="running"]')).toHaveLength(count),
        wait,
      ),
    input: page.getByRole('textbox', { name: 'Terminal input' }),
  };
}

function tabLabels(): string[] {
  return [...document.querySelectorAll('[role="tab"] [data-tab-title]')].map(
    (title) => title.textContent ?? '',
  );
}
