export function pinnedEnv(env: Readonly<Record<string, string | undefined>>, brain?: string) {
  const project = brain ?? (env.OK_BRAIN?.trim() || undefined);
  return {
    project,
    projectId: project ? undefined : env.OK_BRAIN_ID?.trim() || undefined,
  };
}

const RETIRED_PIN_NAMES = ['OK_PROJECT', 'OK_PROJECT_ID'] as const;

export function retiredPinsSet(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  return RETIRED_PIN_NAMES.filter((name) => env[name]?.trim());
}
