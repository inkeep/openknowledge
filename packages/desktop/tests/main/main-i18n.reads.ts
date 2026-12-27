export const ROUND_READS = {
  test: './main-i18n.test.ts',
  reads: 'the source catalogs and the inputs that produce the compiled ones',
  include: [
    'packages/app/src/locales/*/messages.po',
    'packages/app/lingui.config.ts',
    'packages/app/scripts/compile-i18n-catalogs.ts',
  ],
};
