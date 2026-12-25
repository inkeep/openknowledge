export const ROUND_READS = {
  test: './verify-native-config-driver.test.mjs',
  reads: 'the native addon that the command line build copies into its own folder',
  include: ['packages/native-config/**'],
  exclude: ['packages/native-config/tests/**', '**/*.md'],
};
