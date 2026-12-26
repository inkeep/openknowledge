export const ROUND_READS = {
  test: './brain-server-operation.test.ts',
  reads:
    "the server and CLI package manifests read for their versions, the preload that holds an import, the module the test forks to load the built brain check helper with a fault, and the helper's source: the tool's entry, the module that holds the helper's command name, and the helper's own entry with everything it imports",
  roots: [
    'packages/cli/src/background-host/testing/held-import.test-helper.ts',
    'packages/cli/src/brain-checks/stand-in-faults.test-helper.ts',
    'packages/cli/src/brain-check-helper.ts',
  ],
  include: [
    'packages/cli/src/require-node.ts',
    'packages/cli/src/bin.ts',
    'packages/cli/src/brain-checks/helper-command.ts',
    'packages/server/package.json',
    'packages/cli/package.json',
  ],
};
