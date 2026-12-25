export const READ_SCOPE = {
  within: 'packages/desktop',
  tests: [
    '{boot-heartbeat,install-in-flight,mcp-server-name,ok-bin-probe-spawn,server-exit}-wiring.test.ts',
  ],
  reads:
    'the desktop entrypoint, whose source text these tests check because no test can import it',
  include: ['packages/desktop/src/main/index.ts'],
};
