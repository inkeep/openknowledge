/* biome-ignore-all lint/suspicious/noUndeclaredEnvVars: Turbo passes the run identity and task hash through without hashing them. */
export function testRunProvenance() {
  return {
    turboHash: process.env.TURBO_HASH ?? null,
    runId: process.env.GITHUB_RUN_ID ?? null,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
  };
}
