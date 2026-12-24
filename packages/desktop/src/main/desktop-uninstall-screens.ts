import type {
  UninstallFeedbackAnswers,
  UninstallIntent,
  UninstallScreenSpec,
} from '@inkeep/openknowledge-core';
import { getLogger } from './desktop-logger.ts';
import {
  confirmDesktopUninstall,
  type DesktopUninstallBrainCandidate,
  type DesktopUninstallNoticeSpec,
  desktopUninstallConfirmNotice,
  desktopUninstallFailureNotice,
  normalizeDesktopUninstallFeedbackAnswers,
  type RunDesktopUninstallCleanupResult,
  readDesktopUninstallLogForDisplay,
  selectDesktopUninstallBrainsByIndex,
} from './desktop-uninstall.ts';
import { runDesktopUninstallHandoffStep } from './desktop-uninstall-handoff.ts';
import { noticeCloseIsConfirm } from './uninstall-window.ts';

interface UninstallScreenWindow {
  isDestroyed(): boolean;
  destroy(): void;
}

export interface UninstallScreenWindowOptions {
  screen: UninstallScreenSpec;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  title?: string;
  resizable?: boolean;
  onIntent: (intent: UninstallIntent, win: UninstallScreenWindow) => void;
  onClosed?: () => void;
}

interface DesktopUninstallScreensDeps {
  openWindow: (options: UninstallScreenWindowOptions) => Promise<UninstallScreenWindow>;
  workArea: () => { width: number; height: number };
}

interface DesktopUninstallNoticeSize {
  width?: number;
  height?: number;
  resizable?: boolean;
}

export interface DesktopUninstallScreens {
  notice(spec: DesktopUninstallNoticeSpec, size?: DesktopUninstallNoticeSize): Promise<boolean>;
  brainPicker(
    candidates: readonly DesktopUninstallBrainCandidate[],
  ): Promise<DesktopUninstallBrainCandidate[] | null>;
  feedback(accountEmail: string | undefined): Promise<UninstallFeedbackAnswers>;
}

export function createDesktopUninstallScreens(
  deps: DesktopUninstallScreensDeps,
): DesktopUninstallScreens {
  function ask<T>(
    window: Omit<UninstallScreenWindowOptions, 'onIntent' | 'onClosed'>,
    answers: {
      readonly whenClosed: T;
      readonly read: (intent: UninstallIntent, answer: (value: T) => void) => void;
    },
  ): Promise<T> {
    return new Promise((resolve) => {
      deps
        .openWindow({
          ...window,
          onIntent: (intent, win) =>
            answers.read(intent, (value) => {
              resolve(value);
              if (!win.isDestroyed()) win.destroy();
            }),
          onClosed: () => resolve(answers.whenClosed),
        })
        .catch((err: unknown) => {
          getLogger('lifecycle').warn(
            { err, screen: window.screen.kind },
            'desktop uninstall window failed to load',
          );
          resolve(answers.whenClosed);
        });
    });
  }

  function within(least: number, most: number, available: number): number {
    return Math.max(least, Math.min(most, available - 80));
  }

  return {
    notice: (spec, size = {}) =>
      ask<boolean>(
        {
          screen: { kind: 'notice', notice: spec },
          width: size.width ?? 480,
          height: size.height ?? 300,
          resizable: size.resizable ?? false,
          title: spec.title,
        },
        {
          whenClosed: noticeCloseIsConfirm(spec),
          read: (intent, answer) => {
            if (intent.kind === 'notice-confirm') answer(true);
            else if (intent.kind === 'notice-cancel') answer(false);
          },
        },
      ),

    brainPicker: (candidates) => {
      const workArea = deps.workArea();
      return ask<DesktopUninstallBrainCandidate[] | null>(
        {
          screen: {
            kind: 'picker',
            projects: candidates.map(({ path, open, recent, running }) => ({
              path,
              open,
              recent,
              running,
            })),
          },
          width: within(560, 820, workArea.width),
          height: within(460, 680, workArea.height),
          minWidth: 560,
          minHeight: 420,
        },
        {
          whenClosed: null,
          read: (intent, answer) => {
            if (intent.kind === 'picker-confirm')
              answer(selectDesktopUninstallBrainsByIndex(candidates, intent.selectedIndexes));
            else if (intent.kind === 'picker-cancel') answer(null);
          },
        },
      );
    },

    feedback: (accountEmail) => {
      const workArea = deps.workArea();
      return ask<UninstallFeedbackAnswers>(
        {
          screen:
            accountEmail === undefined ? { kind: 'survey' } : { kind: 'survey', accountEmail },
          width: within(520, 620, workArea.width),
          height: within(520, 640, workArea.height),
          minWidth: 480,
          minHeight: 420,
          title: 'Before you go',
        },
        {
          whenClosed: {},
          read: (intent, answer) => {
            if (intent.kind === 'survey-send')
              answer(normalizeDesktopUninstallFeedbackAnswers(intent));
            else if (intent.kind === 'survey-skip') answer({});
          },
        },
      );
    },
  };
}

interface DesktopUninstallFlowDeps {
  candidates: readonly DesktopUninstallBrainCandidate[];
  screens: DesktopUninstallScreens;
  logPath: string;
  collectFeedback: () => Promise<void>;
  launchHandoff: (brainPaths: string[]) => Promise<RunDesktopUninstallCleanupResult>;
  suppressAutoInstallOnQuit: () => void;
  quit: () => void | Promise<void>;
}

export async function runDesktopUninstallFlow(deps: DesktopUninstallFlowDeps): Promise<boolean> {
  const { candidates, screens, logPath, launchHandoff, ...step } = deps;
  const confirmation = await confirmDesktopUninstall({
    candidates,
    showBrainPicker: screens.brainPicker,
    showConfirmNotice: () => screens.notice(desktopUninstallConfirmNotice(), { height: 280 }),
  });
  if (!confirmation.proceed) return false;
  await runDesktopUninstallHandoffStep({
    ...step,
    launchHandoff: () => launchHandoff(confirmation.projectPaths),
    showFailure: async ({ error }) => {
      const logText = readDesktopUninstallLogForDisplay(logPath);
      await screens.notice(desktopUninstallFailureNotice({ error, logPath, logText }), {
        width: 560,
        height: 520,
        resizable: true,
      });
    },
  });
  return true;
}
