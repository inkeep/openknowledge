import '@xterm/xterm/css/xterm.css';

import {
  assertNeverPtyAdoptReason,
  assertNeverPtyCreateReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import {
  buildStartupInjectionBytes,
  buildTerminalInputBytes,
  quoteDroppedTerminalPath,
  startupDialogFor,
  startupInjectionFor,
  type TerminalCli,
  type TerminalLaunchCommand,
  type TerminalShellFamily,
} from '@inkeep/openknowledge-core/handoff';
import { useLingui } from '@lingui/react/macro';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import { useTheme } from 'next-themes';
import { type RefObject, use, useEffect, useEffectEvent, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { pushRoute } from '@/lib/app-route';
import { brainScopeLeaving, getBrainScope, getBrainScopeSignal } from '@/lib/brain-scope';
import type { OkDesktopBridge, OkPtyExit, OkPtyNotice } from '@/lib/desktop-bridge-types';
import { shortcutKey } from '@/lib/keyboard-shortcuts';
import { asksForNewWindow, openInDesktop } from '@/lib/link-hand-off';
import { revealEditor } from '@/lib/reveal-editor';
import { TerminalHostLeavingContext } from '@/lib/terminal-host-leaving';
import { type ToastId, toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { windowsTerminalShellName } from '@/lib/windows-terminal-shell-name';
import { getPageListCache } from '../editor/page-list-cache';
import { openFileWithItsApp, revealOutsideFile } from '../editor/single-file-link-click';
import { hashFromDocPath, hashFromFolderPath } from '../lib/doc-hash';
import { filesFromExternalDrop, isExternalFileDrag } from './file-tree-adapter';
import {
  type TerminalCommandId,
  terminalCommandFor,
  windowsTerminalCommandFor,
} from './handoff/terminal-command-events';
import type { TerminalLaunchIntent } from './handoff/terminal-launch-events';
import { registerBracketedPasteProbe } from './handoff/terminal-paste-mode';
import { TerminalAgentConnectionBanner } from './TerminalAgentConnectionBanner';
import { TerminalCliMissingBanner } from './TerminalCliMissingBanner';
import { TerminalCliUnverifiedBanner } from './TerminalCliUnverifiedBanner';
import { type TerminalExitInfo, TerminalExitNotice } from './TerminalExitNotice';
import { TerminalBannerStack, TerminalNoticeBanner } from './TerminalNoticeBanner';
import { TerminalRefusalNotice } from './TerminalRefusalNotice';
import { TerminalStartingNotice } from './TerminalStartingNotice';
import { type CliLaunchText, resolveCliLaunch } from './terminal-cli-launch';
import { isRenderedContainer, shouldFitForResize } from './terminal-fit-gate';
import { createTerminalFileLinkProvider } from './terminal-link-provider';
import type { TerminalLinkTarget } from './terminal-links';
import { createSameFrameRepaint } from './terminal-render-flush';
import { createResizeThrottle } from './terminal-resize-throttle';
import { restoreScrollReach } from './terminal-scroll-reach';
import {
  armStartupDelivery,
  type PendingDelivery,
  type StartupDelivery,
} from './terminal-startup-delivery';
import { nextWheelReports, sgrWheelReport, wheelReportPosition } from './terminal-wheel';
import { useLiveXtermTheme } from './use-live-xterm-theme';

const PTY_RESIZE_THROTTLE_MS = 100;

// precedent #project-scope-as-one-unit app-wide: Home shells outlive brain switches. A brain releases its watchers on scope abort.
const leftHostSessionWatches = new Map<string, () => void>();

export interface TerminalRerunOffer {
  readonly name: string;
  readonly onRun: () => void;
  readonly onDismiss: () => void;
}

interface TerminalPanelProps {
  readonly bridge: OkDesktopBridge;
  readonly className?: string;
  readonly onClose?: () => void;
  readonly onExit?: (info: { readonly exitCode: number; readonly signal: number | null }) => void;
  readonly onTitleChange?: (title: string) => void;
  readonly launch?: TerminalLaunchIntent | null;
  readonly commandId?: TerminalCommandId | null;
  readonly adoptPtyId?: string | null;
  readonly adoptFolder?: string | null;
  readonly cwd?: string | null;
  readonly rerun?: TerminalRerunOffer | null;
  readonly onPtyId?: (ptyId: string | null) => void;
}

export function TerminalPanel({
  bridge,
  className,
  onClose,
  onExit,
  onTitleChange,
  launch = null,
  commandId = null,
  adoptPtyId = null,
  adoptFolder = null,
  cwd = null,
  rerun = null,
  onPtyId,
}: TerminalPanelProps) {
  const { t } = useLingui();
  const { resolvedTheme } = useTheme();
  const xtermTheme = useLiveXtermTheme(resolvedTheme);
  const [restartKey, setRestartKey] = useState(0);
  const [deliveredLaunch, setDeliveredLaunch] = useState<TerminalLaunchIntent | null>(null);
  const newestRunRef = useRef(0);
  const adoptForThisMount = restartKey === 0 ? adoptPtyId : null;
  return (
    <section
      aria-label={t`Terminal`}
      style={{ backgroundColor: xtermTheme.background }}
      className={cn('relative flex h-full w-full flex-col overflow-clip', className)}
    >
      <div className="relative min-h-0 flex-1">
        <TerminalSession
          key={`${restartKey}:${launch?.nonce ?? ''}:${commandId ?? ''}`}
          bridge={bridge}
          onClose={onClose}
          onExit={onExit}
          onTitleChange={onTitleChange}
          onRestart={(textDelivered) => {
            if (textDelivered) setDeliveredLaunch(launch);
            setRestartKey((k) => k + 1);
          }}
          newestRunRef={newestRunRef}
          launch={launch}
          withoutPrompt={launch !== null && launch === deliveredLaunch}
          commandId={commandId}
          adoptPtyId={adoptForThisMount}
          adoptFolder={adoptFolder}
          cwd={cwd}
          rerun={rerun}
          onPtyId={onPtyId}
        />
      </div>
    </section>
  );
}

type SessionStatus = 'starting' | 'running' | 'no-project' | 'exited';

interface TerminalSessionProps {
  readonly bridge: OkDesktopBridge;
  readonly onClose?: () => void;
  readonly onExit?: (info: { readonly exitCode: number; readonly signal: number | null }) => void;
  readonly onTitleChange?: (title: string) => void;
  readonly onRestart: (textDelivered: boolean) => void;
  readonly newestRunRef: RefObject<number>;
  readonly launch?: TerminalLaunchIntent | null;
  readonly withoutPrompt: boolean;
  readonly commandId?: TerminalCommandId | null;
  readonly adoptPtyId?: string | null;
  readonly adoptFolder?: string | null;
  readonly cwd?: string | null;
  readonly rerun?: TerminalRerunOffer | null;
  readonly onPtyId?: (ptyId: string | null) => void;
}

function exitInfoOf(msg: OkPtyExit): TerminalExitInfo {
  if (msg.neverStarted)
    return msg.hostExited === true
      ? { phase: 'start', reason: 'host-exited' }
      : msg.launchFailure !== undefined
        ? { phase: 'start', reason: 'launch-unsupported' }
        : { phase: 'start', detail: msg.error ?? '' };
  return {
    phase: 'exit',
    exitCode: msg.exitCode,
    signal: msg.signal,
    error: msg.error,
    ...(msg.hostExited === true ? ({ hostExited: true } as const) : {}),
  };
}

type DroppedPathRefusal = 'no-disk-path' | 'no-shell-family' | 'unsupported-shell' | 'unsafe-path';

// UPSTREAM(@xterm/xterm@6.0.0): Bracketed pastes keep raw escapes until xtermjs/xterm.js@898c0d9.
function sanitizeTerminalPasteText(text: string, bracketedPasteMode: boolean): string {
  return bracketedPasteMode ? text.replaceAll('\x1b', '\u241b') : text;
}

function droppedPathRefusal(
  path: string | null,
  family: TerminalShellFamily | null,
): DroppedPathRefusal {
  if (path === null) return 'no-disk-path';
  if (family === null) return 'no-shell-family';
  return family === 'fallback' ? 'unsupported-shell' : 'unsafe-path';
}

function opensContextMenu(
  { button, ctrlKey }: MouseEvent,
  platform: OkDesktopBridge['platform'],
): boolean {
  return button === 2 || (platform === 'darwin' && ctrlKey && button === 0);
}

function sessionHostOf(element: Element | undefined): Element | undefined {
  return element?.closest('[data-session-id]') ?? element;
}

function focusUnclaimedIn(sessionHost: Element | undefined): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || sessionHost?.contains(active) === true;
}

function focusIfUnclaimed(button: HTMLButtonElement | null): void {
  if (button !== null && focusUnclaimedIn(sessionHostOf(button))) button.focus();
}

const REPLAY_CHUNK_SIZE = 16 * 1024;
const INTERRUPT_CHARACTERS = ['\x03', '\x1c'] as const;

function writeReplay(term: Terminal, replay: string, done?: () => void): void {
  for (let start = 0; start < replay.length; start += REPLAY_CHUNK_SIZE) {
    const end = start + REPLAY_CHUNK_SIZE;
    term.write(replay.slice(start, end), end >= replay.length ? done : undefined);
  }
}

function TerminalSession({
  bridge,
  onClose,
  onExit,
  onTitleChange,
  onRestart,
  newestRunRef,
  launch = null,
  withoutPrompt,
  commandId = null,
  adoptPtyId = null,
  adoptFolder = null,
  cwd = null,
  rerun = null,
  onPtyId,
}: TerminalSessionProps) {
  const { t } = useLingui();
  const sayClipboardFailed = useEffectEvent((action: 'copy' | 'paste') => {
    toast.show({
      title:
        action === 'copy'
          ? t`Couldn't copy the text. Try again.`
          : t`Couldn't paste the text. Try again.`,
      tone: 'error',
    });
  });
  const sayLinkDidNotOpen = useEffectEvent(
    (retry: () => void, closed: (shown: ToastId) => void) => {
      const id = toast.show({
        title: t`Couldn't open the link.`,
        tone: 'error',
        actions: {
          main: {
            kind: 'retry',
            onSelect: () => {
              closed(id);
              retry();
            },
          },
        },
        onDismiss: () => closed(id),
        onExpire: () => closed(id),
      });
      return id;
    },
  );
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onExitRef = useRef(onExit);
  const onTitleChangeRef = useRef(onTitleChange);
  const onPtyIdRef = useRef(onPtyId);
  const rerunRef = useRef(rerun);
  const { resolvedTheme } = useTheme();
  const xtermTheme = useLiveXtermTheme(resolvedTheme);
  const termRef = useRef<Terminal | null>(null);
  const initialXtermThemeRef = useRef(xtermTheme);
  const [status, setStatus] = useState<SessionStatus>('starting');
  const [hasOutput, setHasOutput] = useState(false);
  const [connectionCli, setConnectionCli] = useState<TerminalCli | null>(null);
  const [exitInfo, setExitInfo] = useState<TerminalExitInfo | null>(null);
  const [supportFileNotice, setSupportFileNotice] = useState<Extract<
    OkPtyNotice,
    { notice: 'support-file-degraded' }
  > | null>(null);
  const [replayTrimmed, setReplayTrimmed] = useState(false);
  const [pathDropNotice, setPathDropNotice] = useState(false);
  const [manualSubmitNotice, setManualSubmitNotice] = useState(false);
  const [unsentNotice, setUnsentNotice] = useState(false);
  const [chosenShellNotice, setChosenShellNotice] = useState<Extract<
    OkPtyNotice,
    { notice: 'chosen-shell-unavailable' }
  > | null>(null);
  const ptyIdRef = useRef<string | null>(null);
  const textDeliveredRef = useRef(false);
  const declinedRef = useRef(false);
  const terminalHostLeaving = use(TerminalHostLeavingContext);
  const terminalInputEnabledRef = useRef(false);
  const terminalInputRef = useRef<(data: string) => void>(() => undefined);
  const [cliNotice, setCliNotice] = useState<
    { cli: TerminalCli; kind: 'unverified' } | { cli: TerminalCli; kind: 'not-found' } | null
  >(null);

  const shellFamilyRef = useRef<TerminalShellFamily | null>(null);

  useEffect(() => {
    onExitRef.current = onExit;
    onTitleChangeRef.current = onTitleChange;
    onPtyIdRef.current = onPtyId;
    rerunRef.current = rerun;
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    setConnectionCli(null);
    setCliNotice(null);
    setManualSubmitNotice(false);
    setUnsentNotice(false);
    setSupportFileNotice(null);
    setPathDropNotice(false);
    setReplayTrimmed(false);
    setChosenShellNotice(null);
    terminalInputEnabledRef.current = false;

    newestRunRef.current += 1;
    const run = newestRunRef.current;
    let cancelled = false;
    let sessionEnded = false;
    let shellLive = false;
    let ptyId: string | null = null;
    let reattaching: string | null = null;
    let rootFolder = '';
    let delivery: PendingDelivery | null = null;
    let unacked = 0;
    let detached = false;
    let unsubData: (() => void) | undefined;
    let unsubExit: (() => void) | undefined;
    let unsubNotice: (() => void) | undefined;
    let pendingShellNotices: OkPtyNotice[] = [];
    let startupDelivery: StartupDelivery | undefined;
    let unregisterPasteProbe: () => void = () => undefined;
    let titleDisposable: { dispose(): void } | undefined;
    let linkProviderDisposable: { dispose(): void } | undefined;
    let observer: ResizeObserver | undefined;
    let canvasPixelObserver: ResizeObserver | undefined;
    let ptyResizeThrottle: ReturnType<typeof createResizeThrottle> | undefined;
    let documentUnloading = false;
    const markDocumentUnloading = (event: PageTransitionEvent): void => {
      documentUnloading = !event.persisted;
    };
    const markDocumentVisible = (): void => {
      if (document.visibilityState === 'visible') documentUnloading = false;
    };
    let stopWatchingStart: () => void = () => undefined;
    let promptInCommand: StartupDelivery | undefined;
    const sayUnsent = (): void => {
      if (launch?.receipt === undefined) setUnsentNotice(true);
    };
    const answerSender = (sent: boolean, scanner = startupDelivery): void => {
      if (!sent && scanner?.sawDialog()) declinedRef.current = true;
      stopWatchingStart();
      if (sent) textDeliveredRef.current = true;
      launch?.receipt?.settle(sent);
    };
    const answerOnceShellRuns = (
      startedPtyId: string,
      cli: TerminalCli,
      carriesPrompt: boolean,
    ): void => {
      const scanner: StartupDelivery | undefined =
        startupDialogFor(cli) === undefined
          ? undefined
          : armStartupDelivery({
              pending: { kind: 'command', cli },
              platform: bridge.platform,
              ptyId: startedPtyId,
              outputSeen: false,
              onSettled: (outcome) => answerSender(outcome === 'deliver', scanner),
            });
      if (carriesPrompt) promptInCommand = scanner;
      const stopData = bridge.terminal.onData((msg) => {
        if (msg.ptyId !== startedPtyId) return;
        if (scanner === undefined) answerSender(true);
        else scanner.read(msg.data);
      });
      const stopExit = bridge.terminal.onExit((msg) => {
        if (msg.ptyId !== startedPtyId) return;
        textDeliveredRef.current = sawFirstOutput && !scanner?.sawDialog();
        answerSender(false, scanner);
      });
      stopWatchingStart = () => {
        stopWatchingStart = () => undefined;
        promptInCommand = undefined;
        scanner?.cancel();
        stopData();
        stopExit();
      };
    };
    const endSession = (): void => {
      sessionEnded = true;
      answerSender(false);
    };
    window.addEventListener('pagehide', markDocumentUnloading);
    document.addEventListener('visibilitychange', markDocumentVisible);

    const applyShellNotice = (notice: OkPtyNotice): void => {
      if (notice.notice === 'shell-resolved') {
        shellFamilyRef.current = notice.shellFamily;
      } else if (notice.notice === 'launch-exited') {
        if (delivery !== null) {
          const active = startupDelivery ?? armDelivery(delivery);
          active.cancel('cli-exited');
        } else if (promptInCommand !== undefined) {
          promptInCommand.cancel('cli-exited');
          sayUnsent();
        }
      } else if (notice.notice === 'support-file-degraded') {
        setSupportFileNotice(notice);
      } else {
        setChosenShellNotice(notice);
      }
    };

    unsubNotice = bridge.terminal.onNotice((msg) => {
      if (ptyId === null) {
        pendingShellNotices.push(msg);
        return;
      }
      if (msg.ptyId !== ptyId) return;
      applyShellNotice(msg);
    });

    const screenReaderModeAtMount =
      bridge.config.e2eSmoke === true || (bridge.accessibility?.isScreenReaderActive() ?? true);
    let linksRetired = false;
    const linkFailures = new Set<ToastId>();
    const openUrl = (event: MouseEvent, uri: string) => {
      const shownTerm = termRef.current;
      if (shownTerm?.modes.mouseTrackingMode !== 'none') return;
      if (event.button !== 1 && (event.detail > 1 || shownTerm.hasSelection())) return;
      if (opensContextMenu(event, bridge.platform)) return;
      const newWindow = asksForNewWindow(event);
      const open = (): void => {
        openInDesktop(bridge.shell.openExternal, uri, newWindow).catch((error: unknown) => {
          console.warn(
            `[terminal] a link did not open (${error instanceof Error ? error.name : typeof error})`,
          );
          if (!linksRetired)
            linkFailures.add(sayLinkDidNotOpen(open, (shown) => linkFailures.delete(shown)));
        });
      };
      open();
    };
    const term = new Terminal({
      screenReaderMode: screenReaderModeAtMount,
      minimumContrastRatio: 4.5,
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
      fontSize: 13,
      scrollback: 10000,
      smoothScrollDuration: 125,
      scrollSensitivity: 3,
      windowsPty: bridge.platform === 'win32' ? { backend: 'conpty' } : undefined,
      linkHandler: {
        activate: openUrl,
      },
      theme: initialXtermThemeRef.current,
    });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';
    term.loadAddon(new WebLinksAddon(openUrl));

    term.open(container);

    const activateFileLink = (target: TerminalLinkTarget) => {
      switch (target.kind) {
        case 'doc':
          revealEditor();
          pushRoute(hashFromDocPath(DocumentPathSchema.parse(target.relPath)));
          return;
        case 'folder':
          revealEditor();
          pushRoute(hashFromFolderPath(target.relPath));
          return;
        case 'external':
          void revealOutsideFile(target.absPath, bridge.shell);
          return;
        case 'asset':
          void openFileWithItsApp(target.relPath, bridge.shell);
          return;
        default: {
          const _never: never = target;
          return _never;
        }
      }
    };
    linkProviderDisposable = term.registerLinkProvider(
      createTerminalFileLinkProvider({
        brainPath: () => rootFolder,
        readLogicalLine: (bufferLineNumber) => {
          const buf = term.buffer.active;
          const idx = bufferLineNumber - 1;
          if (!buf.getLine(idx)) return undefined;
          let start = idx;
          while (start > 0 && buf.getLine(start)?.isWrapped) start--;
          let end = idx;
          while (buf.getLine(end + 1)?.isWrapped) end++;
          let text = '';
          for (let row = start; row <= end; row++) {
            text += buf.getLine(row)?.translateToString(false) ?? '';
          }
          return { text, startLine: start + 1, cols: term.cols };
        },
        getSnapshot: getPageListCache,
        checkTargetExists: (kind, path) =>
          bridge.project.checkTargetExists({ projectPath: rootFolder, kind, path }),
        onActivate: activateFileLink,
      }),
    );

    const useDomRenderer = bridge.config.e2eSmoke === true;
    if (!useDomRenderer) {
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          console.warn('[terminal] WebGL context lost, falling back to DOM renderer');
          webgl.dispose();
        });
        term.loadAddon(webgl);
      } catch (err) {
        const expected = err instanceof Error && /webgl2?|context/i.test(err.message);
        const log = expected ? console.warn : console.error;
        log('[terminal] WebGL addon failed, using DOM renderer:', err);
      }
    }

    if (
      isRenderedContainer(container.getBoundingClientRect(), window.getComputedStyle(container))
    ) {
      fit.fit();
    }

    const repaintSameFrame = createSameFrameRepaint(term);

    const webglCanvas = container.querySelector<HTMLCanvasElement>('.xterm-screen canvas');
    if (webglCanvas !== null) {
      canvasPixelObserver = new ResizeObserver(() => repaintSameFrame());
      try {
        canvasPixelObserver.observe(webglCanvas, { box: 'device-pixel-content-box' });
      } catch (err) {
        console.warn('[terminal] device-pixel canvas observe failed:', err);
        canvasPixelObserver.disconnect();
        canvasPixelObserver = undefined;
      }
    }

    titleDisposable = term.onTitleChange((title) => {
      if (!cancelled) onTitleChangeRef.current?.(title);
    });

    const sendInput = (data: string): void => {
      const livePtyId = ptyIdRef.current;
      if (cancelled || !terminalInputEnabledRef.current || livePtyId === null) return;
      bridge.terminal.input(livePtyId, data);
    };
    terminalInputRef.current = (data) => {
      markTyped();
      sendInput(data);
    };
    const markInteractive = (focus = true): void => {
      if (cancelled || sessionEnded || terminalInputEnabledRef.current) return;
      terminalInputEnabledRef.current = true;
      setStatus('running');
      if (!focus) return;
      const sessionHost = sessionHostOf(term.element);
      const focusUnclaimed = focusUnclaimedIn(sessionHost);
      const hostRect = sessionHost?.getBoundingClientRect();
      const hostOnScreen =
        sessionHost?.closest('[inert]') == null &&
        hostRect !== undefined &&
        hostRect.width > 0 &&
        hostRect.height > 0;
      if (focusUnclaimed || hostOnScreen) term.focus();
    };

    let keyHeld = false;
    let typed = false;
    const markTyped = (): void => {
      if (typed || !terminalInputEnabledRef.current) return;
      typed = true;
      rerunRef.current?.onDismiss();
    };
    const onPaste = (event: ClipboardEvent): void => {
      markTyped();
      if (!terminalInputEnabledRef.current || !event.clipboardData) return;
      const text = event.clipboardData.getData('text/plain');
      const sanitized = sanitizeTerminalPasteText(text, term.modes.bracketedPasteMode);
      if (sanitized === text) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      term.paste(sanitized);
    };
    container.addEventListener('paste', onPaste, true);
    term.attachCustomKeyEventHandler((event) => {
      if (typeof event.key !== 'string') return false;
      if (event.type === 'keyup') keyHeld = false;
      if (event.type !== 'keydown') return true;
      keyHeld = true;

      const key = shortcutKey(event);
      const platformClipboardKey =
        (bridge.platform === 'linux' || bridge.platform === 'win32') &&
        event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        (key === 'c' || key === 'v');
      if (platformClipboardKey) {
        event.preventDefault();

        if (key === 'c') {
          const hasSelection = term.hasSelection();
          const copiesSelection = event.shiftKey || (bridge.platform === 'win32' && hasSelection);
          if (!copiesSelection) return true;
          if (hasSelection && navigator.clipboard?.writeText) {
            const copied = term.getSelection();
            void navigator.clipboard.writeText(copied).then(
              () => {
                if (cancelled || bridge.platform !== 'win32') return;
                if (term.getSelection() === copied) term.clearSelection();
              },
              (err) => {
                console.warn('[terminal] clipboard copy failed', err);
                sayClipboardFailed('copy');
              },
            );
          }
          return false;
        }

        if (!event.shiftKey && bridge.platform !== 'win32') return true;
        if (!terminalInputEnabledRef.current) return false;
        if (navigator.clipboard?.readText) {
          void navigator.clipboard
            .readText()
            .then((text) => {
              const ptyId = ptyIdRef.current;
              if (cancelled || ptyId === null) return;
              markTyped();
              term.paste(sanitizeTerminalPasteText(text, term.modes.bracketedPasteMode));
            })
            .catch((err) => {
              console.warn('[terminal] clipboard paste failed', err);
              if (!cancelled) sayClipboardFailed('paste');
            });
        }
        return false;
      }

      if (!event.shiftKey) return true;
      if (event.key === 'Tab') {
        event.preventDefault();
        return true;
      }
      if (event.key === 'Enter') {
        const ptyId = ptyIdRef.current;
        if (ptyId === null) return true;
        event.preventDefault();
        markTyped();
        sendInput('\n');
        return false;
      }
      return true;
    });

    let wheelRowAccumulator = 0;
    let warnedMissingCellHeight = false;
    term.attachCustomWheelEventHandler((event) => {
      const core = (
        term as unknown as {
          _core?: {
            coreMouseService?: { activeEncoding?: string };
            _renderService?: {
              dimensions?: { css?: { cell?: { width?: number; height?: number } } };
            };
          };
        }
      )._core;
      const encoding = core?.coreMouseService?.activeEncoding;
      const sgrTrackingActive =
        term.modes.mouseTrackingMode !== 'none' &&
        (encoding === 'SGR' || encoding === 'SGR_PIXELS');
      if (!sgrTrackingActive) {
        wheelRowAccumulator = 0;
        return true;
      }
      if (!terminalInputEnabledRef.current || event.deltaY === 0) return true;
      const measuredCellHeight = core?._renderService?.dimensions?.css?.cell?.height;
      if (measuredCellHeight === undefined && !warnedMissingCellHeight) {
        warnedMissingCellHeight = true;
        console.warn(
          '[terminal] xterm cell-height internal not found; wheel scroll using fallback. An xterm upgrade may have moved _core._renderService.dimensions.css.cell.height.',
        );
      }
      const cellHeight = measuredCellHeight ?? 17;
      const { count, button, accumulator } = nextWheelReports(
        event.deltaY,
        event.deltaMode,
        wheelRowAccumulator,
        { cellHeight, sensitivity: 1.5, maxRowsPerEvent: 20, viewportRows: term.rows },
      );
      wheelRowAccumulator = accumulator;
      if (count > 0) {
        const rect = (
          term.element?.querySelector('.xterm-screen') ?? term.element
        )?.getBoundingClientRect();
        const position = wheelReportPosition(
          rect === undefined ? undefined : event.clientX - rect.left,
          rect === undefined ? undefined : event.clientY - rect.top,
          {
            cellWidth: core?._renderService?.dimensions?.css?.cell?.width,
            cellHeight,
            cols: term.cols,
            rows: term.rows,
            pixels: encoding === 'SGR_PIXELS',
          },
        );
        sendInput(sgrWheelReport(button, position).repeat(count));
      }
      return false;
    });

    let sawFirstOutput = false;
    const markFirstOutput = () => {
      if (sawFirstOutput) return;
      sawFirstOutput = true;
      setHasOutput(true);
    };

    const attachSession = (livePtyId: string): void => {
      leftHostSessionWatches.get(livePtyId)?.();
      ptyId = livePtyId;
      ptyIdRef.current = livePtyId;
      unregisterPasteProbe();
      unregisterPasteProbe = registerBracketedPasteProbe(
        livePtyId,
        () => term.modes.bracketedPasteMode,
      );
      onPtyIdRef.current?.(livePtyId);
      for (const notice of pendingShellNotices) {
        if (notice.ptyId !== livePtyId) continue;
        applyShellNotice(notice);
      }
      pendingShellNotices = [];

      term.onData((data) => {
        if (keyHeld) markTyped();
        if (INTERRUPT_CHARACTERS.some((character) => data.includes(character)))
          startupDelivery?.cancel('interrupted');
        sendInput(data);
      });

      unsubData = bridge.terminal.onData((msg) => {
        if (msg.ptyId !== ptyId) return;
        markFirstOutput();
        const bytes = msg.data.length;
        unacked += bytes;
        term.write(msg.data, () => {
          if (detached) return;
          unacked -= bytes;
          bridge.terminal.drain(msg.ptyId, bytes);
        });
        startupDelivery?.read(msg.data);
      });

      unsubExit = bridge.terminal.onExit((msg) => {
        if (msg.ptyId !== ptyId) return;
        sessionEnded = true;
        if (delivery !== null) answerSender(false);
        terminalInputEnabledRef.current = false;
        setExitInfo(exitInfoOf(msg));
        setStatus('exited');
        if (!msg.neverStarted) onExitRef.current?.({ exitCode: msg.exitCode, signal: msg.signal });
      });

      ptyResizeThrottle = createResizeThrottle(() => {
        if (ptyId) bridge.terminal.resize(ptyId, term.cols, term.rows);
      }, PTY_RESIZE_THROTTLE_MS);
      observer = new ResizeObserver((entries) => {
        if (!shouldFitForResize(entries)) return;
        const colsBefore = term.cols;
        const rowsBefore = term.rows;
        fit.fit();
        if (term.cols !== colsBefore || term.rows !== rowsBefore) {
          repaintSameFrame();
          restoreScrollReach(term);
        }
        ptyResizeThrottle?.request();
      });
      observer.observe(container);
    };

    const startSession = async (livePtyId: string): Promise<void> => {
      let failure: TerminalExitInfo;
      try {
        const attached = await bridge.terminal.start(livePtyId);
        if (attached.ok) {
          shellLive = true;
          if (cancelled) return;
          if (attached.shellFamily !== undefined) shellFamilyRef.current = attached.shellFamily;
          setReplayTrimmed(attached.truncated === true);
          if (attached.replay !== '') {
            markFirstOutput();
            writeReplay(term, attached.replay);
          }
          return;
        }
        if (cancelled) return;
        console.error('[terminal] shell start refused:', attached.reason, livePtyId);
        switch (attached.reason) {
          case 'not-started':
          case 'unknown-session':
          case 'host-unavailable':
            failure = { phase: 'start', reason: attached.reason };
            break;
          default:
            assertNeverPtyAdoptReason(attached.reason);
        }
      } catch (err) {
        console.error('[terminal] initial start() failed:', err);
        failure = { phase: 'start', detail: err instanceof Error ? err.message : String(err) };
      }
      if (cancelled || sessionEnded || shellLive) return;
      endSession();
      terminalInputEnabledRef.current = false;
      setExitInfo(failure);
      setStatus('exited');
    };

    const typeStartupText = (pending: PendingDelivery): void => {
      if (pending.kind === 'stage') {
        sendInput(buildTerminalInputBytes(pending.text, term.modes.bracketedPasteMode));
        term.focus();
        return;
      }
      const isWindowsStagedPaste = bridge.platform === 'win32';
      sendInput(isWindowsStagedPaste ? pending.stagedBytes : pending.bytes);
      term.focus();
      if (isWindowsStagedPaste) setManualSubmitNotice(true);
    };

    const armDelivery = (pending: PendingDelivery): StartupDelivery => {
      startupDelivery = armStartupDelivery({
        pending,
        platform: bridge.platform,
        ptyId,
        outputSeen: sawFirstOutput,
        onSettled: (outcome) => {
          delivery = null;
          const delivers = outcome === 'deliver' && terminalInputEnabledRef.current;
          if (delivers) typeStartupText(pending);
          else sayUnsent();
          answerSender(delivers);
          startupDelivery = undefined;
        },
      });
      return startupDelivery;
    };

    const drainUntilAdopted = (keptPtyId: string): void => {
      const lifetime = getBrainScope().brainPath === null ? null : getBrainScopeSignal();
      const unsubscribeData = bridge.terminal.onData((msg) => {
        if (msg.ptyId === keptPtyId) bridge.terminal.drain(msg.ptyId, msg.data.length);
      });
      const unsubscribeExit = bridge.terminal.onExit((msg) => {
        if (msg.ptyId !== keptPtyId) return;
        release();
      });
      const release = (): void => {
        unsubscribeData();
        unsubscribeExit();
        lifetime?.removeEventListener('abort', release);
        leftHostSessionWatches.delete(keptPtyId);
      };
      leftHostSessionWatches.get(keptPtyId)?.();
      leftHostSessionWatches.set(keptPtyId, release);
      lifetime?.addEventListener('abort', release);
    };

    void (async () => {
      if (adoptPtyId !== null) {
        reattaching = adoptPtyId;
        let adopted: Awaited<ReturnType<typeof bridge.terminal.adopt>>;
        try {
          adopted = await bridge.terminal.adopt(adoptPtyId);
        } catch (err) {
          console.error('[terminal] adopt() failed:', err);
          adopted = { ok: false, reason: 'unknown-session' };
        }
        if (cancelled) return;
        reattaching = null;
        if (adopted.ok) {
          term.resize(adopted.cols, adopted.rows);
          rootFolder = adoptFolder ?? '';
          shellFamilyRef.current = adopted.shellFamily ?? null;
          setReplayTrimmed(adopted.truncated === true);
          const replay = adopted.replay;
          const hasReplay = replay !== '';
          attachSession(adoptPtyId);
          shellLive = true;
          if (hasReplay) {
            markFirstOutput();
            const focused = document.activeElement;
            writeReplay(term, replay, () => markInteractive(document.activeElement === focused));
            startupDelivery?.read(replay);
          } else {
            markInteractive();
          }
          return;
        }
      }

      let launchCommand: string | TerminalLaunchCommand | undefined;
      let launchCli: TerminalCli | undefined;
      let cliText: CliLaunchText | undefined;
      if (launch !== null && adoptPtyId === null) {
        if (launch.cli === null) {
          launchCommand = launch.command;
        } else {
          launchCli = launch.cli;
          const { cli, nonce } = launch;
          const asked =
            withoutPrompt || launch.receipt?.returned() ? { cli, nonce, prompt: null } : launch;
          const resolved = await resolveCliLaunch(asked, {
            terminal: bridge.terminal,
            platform: bridge.platform,
            cancelled: () => cancelled,
          });
          if (cancelled) return;
          if (resolved.kind === 'launch') {
            setConnectionCli(launch.cli);
            launchCommand = resolved.command;
            cliText = resolved.text;
          } else {
            setCliNotice({ cli: launch.cli, kind: resolved.kind });
            answerSender(false);
          }
        }
      } else if (commandId !== null && adoptPtyId === null) {
        launchCommand =
          bridge.platform === 'win32'
            ? windowsTerminalCommandFor(commandId)
            : terminalCommandFor(commandId);
      }

      let result: Awaited<ReturnType<typeof bridge.terminal.create>>;
      try {
        result = await bridge.terminal.create({
          cols: term.cols,
          rows: term.rows,
          launchCommand,
          launchCli,
          ...(cwd === null ? {} : { cwd }),
        });
      } catch (err) {
        console.error('[terminal] create() failed:', err);
        if (cancelled) return;
        endSession();
        setExitInfo({
          phase: 'start',
          detail: err instanceof Error ? err.message : String(err),
        });
        setStatus('exited');
        return;
      }

      if (cancelled) {
        if (result.ok)
          void bridge.terminal
            .kill(result.ptyId)
            .catch((err) => console.warn('[terminal] kill after cancelled mount failed:', err));
        return;
      }
      if (!result.ok) {
        endSession();
        switch (result.reason) {
          case 'no-project':
            setStatus(result.reason);
            break;
          case 'agent-folder-unavailable':
            setExitInfo({ phase: 'start', reason: result.reason });
            setStatus('exited');
            break;
          default:
            assertNeverPtyCreateReason(result.reason);
        }
        return;
      }

      const staged = cliText?.stagePaste;
      const injectionBytes =
        launchCli !== undefined && cliText?.prompt != null
          ? buildStartupInjectionBytes(launchCli, cliText.prompt, bridge.platform)
          : null;
      let pending: PendingDelivery | null = null;
      if (injectionBytes != null && launchCli !== undefined) {
        const cfg = startupInjectionFor(launchCli, bridge.platform);
        pending = {
          kind: 'inject',
          cli: launchCli,
          bytes: injectionBytes,
          stagedBytes:
            bridge.platform === 'win32' && cfg != null && injectionBytes.endsWith(cfg.submit)
              ? injectionBytes.slice(0, -cfg.submit.length)
              : injectionBytes,
        };
      } else if (cliText?.prompt != null && staged != null) {
        console.warn(
          '[terminal] TerminalLaunchIntent carried both prompt and stagePaste; dropping stagePaste',
        );
      } else if (
        launchCli !== undefined &&
        launchCommand !== undefined &&
        staged != null &&
        staged !== ''
      ) {
        pending = { kind: 'stage', cli: launchCli, text: staged };
      }
      delivery = pending;

      // STOP: attachSession installs onData/onExit before start() posts the spawn (terminal-manager.ts, same tick); once start() resolves, nothing below may await before armDelivery or the shell's first output outruns the scanner.
      rootFolder = result.folder ?? '';
      if (cliText !== undefined && launchCli !== undefined && pending === null)
        answerOnceShellRuns(result.ptyId, launchCli, cliText.prompt !== null);
      attachSession(result.ptyId);
      await startSession(result.ptyId);
      if (!shellLive) answerSender(false);
      if (cancelled || sessionEnded) return;
      markInteractive();
      if (delivery !== null) armDelivery(delivery);
    })().catch((err) => {
      console.error('[terminal] mount sequence failed:', err);
      if (cancelled || sessionEnded) return;
      if (shellLive) {
        markInteractive();
        return;
      }
      endSession();
      terminalInputEnabledRef.current = false;
      setExitInfo({ phase: 'start', detail: err instanceof Error ? err.message : String(err) });
      setStatus('exited');
    });

    return () => {
      linksRetired = true;
      for (const failure of linkFailures) toast.clear(failure);
      cancelled = true;
      const keptRunning = brainScopeLeaving() || terminalHostLeaving.current;
      const ownedPtyId = ptyId ?? reattaching;
      if (terminalHostLeaving.current && !sessionEnded && ownedPtyId !== null) {
        detached = true;
        if (ptyId !== null && unacked > 0) bridge.terminal.drain(ptyId, unacked);
        unacked = 0;
        drainUntilAdopted(ownedPtyId);
      }
      const promptStillGoes = keptRunning && ptyId !== null && delivery === null;
      if (!promptStillGoes) {
        stopWatchingStart();
        queueMicrotask(() => {
          if (newestRunRef.current === run) answerSender(false);
        });
      }
      terminalInputEnabledRef.current = false;
      terminalInputRef.current = () => undefined;
      window.removeEventListener('pagehide', markDocumentUnloading);
      container.removeEventListener('paste', onPaste, true);
      document.removeEventListener('visibilitychange', markDocumentVisible);
      startupDelivery?.cancel();
      unregisterPasteProbe();
      ptyIdRef.current = null;
      onPtyIdRef.current?.(null);
      termRef.current = null;
      observer?.disconnect();
      canvasPixelObserver?.disconnect();
      ptyResizeThrottle?.cancel();
      unsubData?.();
      unsubExit?.();
      unsubNotice?.();
      titleDisposable?.dispose();
      linkProviderDisposable?.dispose();
      term.dispose();
      if (ptyId && !documentUnloading && !keptRunning)
        void bridge.terminal
          .kill(ptyId)
          .catch((err) => console.warn('[terminal] kill on unmount failed:', err));
    };
  }, [
    bridge,
    adoptPtyId,
    adoptFolder,
    launch,
    withoutPrompt,
    commandId,
    cwd,
    terminalHostLeaving,
    newestRunRef,
  ]);

  useEffect(() => {
    const term = termRef.current;
    if (term === null) return;
    term.options.theme = xtermTheme;
  }, [xtermTheme]);

  useEffect(() => {
    const accessibility = bridge.accessibility;
    if (accessibility == null || bridge.config.e2eSmoke === true) return;
    return accessibility.onScreenReaderChanged((active) => {
      const term = termRef.current;
      if (term !== null) term.options.screenReaderMode = active;
    });
  }, [bridge]);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    function onDragOver(event: DragEvent) {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
    }
    function onDrop(event: DragEvent) {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      if (!terminalInputEnabledRef.current) return;
      const family = shellFamilyRef.current;
      const refusals: DroppedPathRefusal[] = [];
      const escapedPaths = filesFromExternalDrop(event).flatMap((file) => {
        const path = bridge.getPathForFile(file);
        const quoted =
          path === null || family === null ? null : quoteDroppedTerminalPath(family, path);
        if (quoted === null) {
          refusals.push(droppedPathRefusal(path, family));
          return [];
        }
        return [quoted];
      });
      if (refusals.length > 0) {
        setPathDropNotice(true);
        console.warn('[terminal] dropped paths not inserted:', refusals);
      }
      if (escapedPaths.length === 0) return;
      terminalInputRef.current(`${escapedPaths.join(' ')} `);
    }
    container.addEventListener('dragover', onDragOver, { capture: true });
    container.addEventListener('drop', onDrop, { capture: true });
    return () => {
      container.removeEventListener('dragover', onDragOver, { capture: true });
      container.removeEventListener('drop', onDrop, { capture: true });
    };
  }, [bridge]);

  const isSettling = status === 'starting' || (status === 'running' && !hasOutput);
  const rerunName = rerun?.name;
  const unavailableShellName =
    chosenShellNotice === null ? null : windowsTerminalShellName(chosenShellNotice.chosenShell);

  return (
    <div className="flex h-full w-full flex-col">
      <TerminalBannerStack onFocusLost={() => termRef.current?.focus()}>
        {status === 'running' && rerun !== null ? (
          <TerminalNoticeBanner
            testId="terminal-rerun-notice-banner"
            action={
              <Button size="sm" className="shrink-0" onClick={rerun.onRun}>
                {t`Run again`}
              </Button>
            }
            onDismiss={rerun.onDismiss}
          >
            {t`This tab ran ${rerunName} before it closed.`}
          </TerminalNoticeBanner>
        ) : null}
        {status === 'running' && connectionCli !== null ? (
          <TerminalAgentConnectionBanner
            key={connectionCli}
            cli={connectionCli}
            onRestart={() => onRestart(false)}
          />
        ) : null}
        {status === 'running' && cliNotice ? (
          cliNotice.kind === 'not-found' ? (
            <TerminalCliMissingBanner
              cli={cliNotice.cli}
              bridge={bridge}
              onDismiss={() => setCliNotice(null)}
            />
          ) : (
            <TerminalCliUnverifiedBanner cli={cliNotice.cli} onDismiss={() => setCliNotice(null)} />
          )
        ) : null}
        {status === 'running' && unsentNotice ? (
          <TerminalNoticeBanner
            testId="terminal-unsent-notice-banner"
            role="alert"
            action={
              <Button size="sm" className="shrink-0" onClick={() => onRestart(false)}>
                {t`Restart terminal`}
              </Button>
            }
            onDismiss={() => setUnsentNotice(false)}
          >
            {t`Couldn't send your prompt — please try again.`}
          </TerminalNoticeBanner>
        ) : null}
        {status === 'running' ? (
          pathDropNotice ? (
            <TerminalNoticeBanner
              testId="terminal-path-drop-notice-banner"
              onDismiss={() => setPathDropNotice(false)}
            >
              {t`Some dropped files could not be inserted safely.`}
            </TerminalNoticeBanner>
          ) : supportFileNotice ? (
            <TerminalNoticeBanner
              testId="terminal-support-file-notice-banner"
              onDismiss={() => setSupportFileNotice(null)}
            >
              {supportFileNotice.reason === 'containment-refused'
                ? t`OpenKnowledge couldn't write launch settings under .openknowledge/local/terminal because the folder is not safely contained in this brain. Check that it is a real folder inside the brain, not a link. Claude will ask you to approve OpenKnowledge.`
                : t`OpenKnowledge couldn't write launch settings under .openknowledge/local/terminal this time. Check that the folder is writable. Claude will ask you to approve OpenKnowledge.`}
            </TerminalNoticeBanner>
          ) : manualSubmitNotice ? (
            <TerminalNoticeBanner
              testId="terminal-manual-submit-notice-banner"
              onDismiss={() => setManualSubmitNotice(false)}
            >
              {t`The prompt was pasted but not submitted automatically. Review it, then press Enter to send it.`}
            </TerminalNoticeBanner>
          ) : unavailableShellName !== null ? (
            <TerminalNoticeBanner
              testId="terminal-chosen-shell-notice-banner"
              onDismiss={() => setChosenShellNotice(null)}
            >
              {t`${unavailableShellName} wasn't found in Program Files, the Windows folder or your user folder, so this terminal opened the shell Automatic finds instead. You can change the terminal shell in Settings.`}
            </TerminalNoticeBanner>
          ) : null
        ) : null}
        {replayTrimmed ? (
          <TerminalNoticeBanner
            testId="terminal-replay-trimmed"
            onDismiss={() => setReplayTrimmed(false)}
          >
            {t`… earlier output trimmed`}
          </TerminalNoticeBanner>
        ) : null}
      </TerminalBannerStack>
      <div className="relative min-h-5 flex-1">
        <div
          ref={containerRef}
          data-terminal-status={status}
          aria-busy={isSettling}
          className="h-full w-full px-1.5"
        />
        {isSettling ? (
          <TerminalStartingNotice className="pointer-events-none absolute inset-0 z-20" />
        ) : null}
      </div>
      {status === 'exited' && exitInfo ? (
        <TerminalExitNotice
          info={exitInfo}
          onRestart={() => {
            if (declinedRef.current) launch?.receipt?.restart?.();
            onRestart(textDeliveredRef.current);
          }}
          actionRef={exitInfo.phase === 'start' ? focusIfUnclaimed : undefined}
        />
      ) : null}
      {status === 'no-project' ? <TerminalRefusalNotice onClose={onClose} /> : null}
    </div>
  );
}
