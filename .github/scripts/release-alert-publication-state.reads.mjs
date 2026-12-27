export const ROUND_READS = {
  test: './release-alert-publication-state.test.mjs',
  reads: 'The release and retry steps and the alert payload builder those steps invoke',
  include: [
    '.github/workflows/desktop-release.yml',
    '.github/workflows/desktop-release-auto-retry.yml',
  ],
  roots: ['.github/scripts/build-smoke-alert-payload.mjs'],
};
