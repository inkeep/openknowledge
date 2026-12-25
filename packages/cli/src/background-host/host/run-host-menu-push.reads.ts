export const ROUND_READS = {
  test: './run-host-menu-push.test.ts',
  reads:
    "the bundled cloud discovery skill the discovery index is written from, the parse worker module the server starts by path with everything it imports, the server and CLI package manifests read for their versions, the CLI one by the built brain check helper, the module the host forks to load that helper with a test's faults, and the helper's source: the tool's entry, the module that holds the helper's command name, and the helper's own entry with everything it imports",
  roots: [
    'packages/server/src/parse-worker.ts',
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
