export const ROUND_READS = {
  test: './restart-collab-server.test.ts',
  reads: 'the source catalogs and the inputs that produce the compiled lock recovery messages',
  include: [
    'packages/app/src/locales/*/messages.po',
    'packages/app/lingui.config.ts',
    'packages/app/scripts/compile-i18n-catalogs.ts',
  ],
};
