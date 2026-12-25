export const ROUND_READS = {
  test: './shipped-fix-containment-shape.test.mjs',
  reads:
    'the release workflows whose steps it runs, the scripts those steps start and the modules they load',
  include: [
    '.github/scripts/build-smoke-alert-payload.mjs',
    '.github/scripts/release-line.mjs',
    '.github/scripts/shipped-fix-containment.mjs',
    '.github/workflows/{bug-lane,desktop-release,point-release,promote-stable,select-beta-to-promote}.yml',
    'scripts/build-slack-release-payload.mjs',
    'scripts/git-clean-env.mjs',
  ],
};
