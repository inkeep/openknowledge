export const ROUND_READS = {
  test: './open-in-app.test.ts',
  reads:
    'the CLI host, its forked brain check helper, the module that loads that helper with faults and the discovery skill',
  roots: [
    'packages/cli/src/brain-checks/stand-in-faults.test-helper.ts',
    'packages/cli/src/brain-check-helper.ts',
  ],
  include: [
    'packages/cli/src/require-node.ts',
    'packages/cli/src/bin.ts',
    'packages/cli/src/brain-checks/helper-command.ts',
    'packages/server/assets/skills/discovery/SKILL.md',
    'packages/server/package.json',
    'packages/cli/package.json',
  ],
};
