import type {
  OkDesktopBridge,
  OkMcpWiringConfirmRequest,
  OkMcpWiringShowPayload,
  OkShowIconAndStartAtLoginNotApplied,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { onTestFinished } from 'vitest';
import { installMcpConsentListener } from '@/lib/mcp-consent-store';

export const FIRST_RUN: OkMcpWiringShowPayload = {
  origin: 'first-run',
  pathInstall: { shellDetected: true, rcFilesToTouch: ['~/.zshrc'], alreadyInstalled: false },
  globalSkills: [],
};

export function setupBridge({
  offered = true,
  payload = FIRST_RUN,
  notApplied = async () => null,
}: {
  readonly offered?: boolean;
  readonly payload?: OkMcpWiringShowPayload;
  readonly notApplied?: () => Promise<OkShowIconAndStartAtLoginNotApplied | null>;
} = {}) {
  const listeners = new Set<(payload: OkMcpWiringShowPayload) => void>();
  const recorded: ('finish' | 'skip')[] = [];
  const finished: OkMcpWiringConfirmRequest[] = [];
  let readySignals = 0;
  const offer = () => {
    for (const listener of listeners) listener(payload);
  };
  const mcpWiring: OkDesktopBridge['mcpWiring'] = {
    onShow: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    signalReady: () => {
      readySignals += 1;
      if (offered) offer();
    },
    detectedEditors: async () => ({ editors: [], globalSkills: [] }),
    confirm: async (request) => {
      recorded.push('finish');
      finished.push(request);
      return { ok: true };
    },
    showIconAndStartAtLoginNotApplied: notApplied,
    skip: async () => {
      recorded.push('skip');
      return { ok: true };
    },
    reconfigure: async () => false,
  };
  return {
    mcpWiring,
    beforeStart: () => {
      const uninstall = installMcpConsentListener({ bridge: window.okDesktop });
      onTestFinished(() => uninstall?.());
    },
    recorded,
    finished,
    readySignals: () => readySignals,
    offer,
  };
}
