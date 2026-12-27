export const LIBRARY_NATIVE = 'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/native';
export const PACKAGE_NATIVE = 'app.asar.unpacked/node_modules/@inkeep/openknowledge-native-config';
const CLI_WATCHER_SCOPE = 'cli/node_modules/@parcel';
export const NATIVE_DIRS: readonly string[] = [
  PACKAGE_NATIVE,
  LIBRARY_NATIVE,
  'cli/dist/native',
  'cli/node_modules/@inkeep/openknowledge-native-config',
];
export const SOUND_ASAR: readonly string[] = [
  'package.json',
  'out/main/index.js',
  'out/main/desktop-build.json',
  'out/main/utility/brain-file-admission.js',
  'node_modules/@inkeep/openknowledge-server/dist/index.mjs',
  'node_modules/@inkeep/openknowledge-core/dist/index.mjs',
  'node_modules/@inkeep/openknowledge-local-brain/dist/brain-file-admission.mjs',
];
const forWindows = (target: string) => target.startsWith('win32-');

export function soundAsar(...targets: string[]): readonly string[] {
  return [
    ...SOUND_ASAR,
    ...(targets.some(forWindows) ? ['out/renderer/index.html', 'out/renderer/uninstall.html'] : []),
  ];
}
const commonFiles = [
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  `${PACKAGE_NATIVE}/index.js`,
  `${PACKAGE_NATIVE}/package.json`,
  'cli/dist/cli.mjs',
  'cli/project/openknowledge.mjs',
  'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/cli.mjs',
  'desktop-build.json',
  'cli/dist/imported-folder-check-worker.mjs',
  'cli/dist/brain-check-helper.mjs',
  'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/brain-check-helper.mjs',
  'cli/dist/native/index.js',
  'cli/node_modules/@inkeep/openknowledge-native-config/index.js',
  `${CLI_WATCHER_SCOPE}/watcher/index.js`,
  'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/index.mjs',
  `${LIBRARY_NATIVE}/index.js`,
  'app.asar.unpacked/node_modules/@napi-rs/keyring/index.js',
  'locales/en/messages.json',
  'slidev-runner/native-preview.mjs',
  'slidev-runner/compile-gate.mjs',
  'slidev-runner/slidev-path.mjs',
  'slidev-runner/verify.mjs',
  'slidev-plugin/package.json',
  'slidev-plugin/package-lock.json',
  'slidev-plugin/payload.mjs',
];

function watcherAddon(target: string): string {
  const name = target.replace(/-gnu$/, '-glibc').replace(/-msvc$/, '');
  return `${CLI_WATCHER_SCOPE}/watcher-${name}/watcher.node`;
}

export function soundDisk(...targets: string[]): readonly string[] {
  return [
    ...commonFiles,
    ...(targets.some((target) => target.startsWith('darwin-'))
      ? ['app.asar.unpacked/out/native/macos-spaces.node']
      : []),
    ...(targets.some(forWindows) ? [] : ['app/index.html', 'app/uninstall.html']),
    ...NATIVE_DIRS.flatMap((dir) => targets.map((target) => `${dir}/native-config.${target}.node`)),
    ...targets.map(watcherAddon),
  ];
}

export const expectedBuild = {
  format: 1,
  intent: 'official',
  command: 'build',
  slot: 'stable',
  embeddedOrigin: 'https://build.example',
  rawVariant: 'stable',
  updates: 'vendor',
  purpose: 'distribution',
  catalog: 'terminal-fallback',
  version: '1.2.3',
  buildSha: null,
  buildId: 'a'.repeat(64),
  simulateOffline: false,
} as const;
