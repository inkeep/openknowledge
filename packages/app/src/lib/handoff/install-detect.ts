import type { HandoffTarget, InstallState } from '@inkeep/openknowledge-core/handoff';
import { connectLocalApi } from '@/lib/local-api-client';
import { KNOWN_TARGETS } from './targets.ts';

export const UNIQUE_SCHEMES: ReadonlyArray<string> = [
  ...new Set(KNOWN_TARGETS.flatMap((t) => t.schemes)),
];

interface SchemeProbeResult {
  readonly installed: boolean;
  readonly displayName?: string;
  readonly unanswered?: true;
}

export interface ListedInstallState extends InstallState {
  readonly unanswered?: true;
}

export type SchemeStates = Readonly<Record<string, SchemeProbeResult>>;

export function schemeStatesToTargetStates(
  schemeStates: SchemeStates,
): Record<HandoffTarget, ListedInstallState> {
  const out = {} as Record<HandoffTarget, ListedInstallState>;
  for (const target of KNOWN_TARGETS) {
    const scheme = target.schemes[0];
    const probed = scheme !== undefined ? schemeStates[scheme] : undefined;
    out[target.id] =
      probed === undefined
        ? { installed: null }
        : {
            installed: probed.installed,
            ...(probed.displayName !== undefined ? { displayName: probed.displayName } : {}),
            ...(probed.unanswered === true ? { unanswered: true } : {}),
          };
  }
  return out;
}

export async function probeViaElectron(deps: {
  detectProtocol: (schemeName: string) => Promise<SchemeProbeResult>;
  schemes?: ReadonlyArray<string>;
}): Promise<SchemeStates> {
  const schemes = deps.schemes ?? UNIQUE_SCHEMES;
  const answers = await Promise.all(
    schemes.map(async (scheme) => {
      const schemeName = scheme.replace(/:$/, '');
      try {
        const result = await deps.detectProtocol(schemeName);
        return [[scheme, result] as const];
      } catch (error) {
        console.warn('[handoff] could not check for an installed app:', scheme, error);
        return [];
      }
    }),
  );
  return Object.fromEntries(answers.flat());
}

export async function probeViaLocalApi(
  deps: { readonly signal?: AbortSignal } = {},
): Promise<SchemeStates> {
  let installed: Readonly<Record<string, unknown>>;
  try {
    const api = await connectLocalApi({ validation: 'full' });
    if (api === undefined) return {};
    installed = await api.agents.installed.get(undefined, { signal: deps.signal });
  } catch (err) {
    if (deps.signal?.aborted) throw err;
    console.warn('[handoff] could not check for installed apps:', err);
    return {};
  }
  const out: Record<string, SchemeProbeResult> = {};
  for (const scheme of UNIQUE_SCHEMES) {
    const key = scheme.replace(/:$/, '');
    out[scheme] = { installed: installed[key] === true };
  }
  return out;
}

export const NO_ANSWER: SchemeStates = Object.fromEntries(
  UNIQUE_SCHEMES.map((scheme) => [scheme, { installed: false, unanswered: true }]),
);

export interface InstalledApps {
  readonly states: SchemeStates;
  readonly lastAnswers: SchemeStates;
  readonly complete: boolean;
}

export function installedAppsAfter(
  known: InstalledApps | undefined,
  answered: SchemeStates,
): InstalledApps {
  const foundInstalled = Object.fromEntries(
    Object.entries(known?.states ?? {}).filter(([, { installed }]) => installed),
  );
  return {
    states: { ...foundInstalled, ...answered },
    lastAnswers: { ...known?.lastAnswers, ...answered },
    complete: UNIQUE_SCHEMES.every((scheme) => scheme in answered),
  };
}
