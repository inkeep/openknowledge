import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { packagedPageRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { decodeDesktopBuild, requireMatchingBuild } from '@inkeep/openknowledge-core/desktop-build';
import { listAsarHeaderPaths, readAsarFile, readAsarHeader } from './lib/asar-header.mjs';
import { BUILDER_ARCH_NAMES } from './sqlite-build-targets.mjs';

export const FORBIDDEN_BUNDLE_PATHS = [
  {
    pattern: /(^|\/)CACHEDIR\.TAG$/,
    reason: 'a build cache directory (a Rust cargo `target/` tree)',
  },
  {
    pattern: /^app\.asar\/(?!(out|node_modules)(\/|$)|package\.json$)/,
    reason: 'desktop package files outside out/, node_modules/ and package.json',
  },
  {
    pattern:
      /^(cli\/dist|app\.asar(\.unpacked)?\/node_modules\/@inkeep\/openknowledge\/dist)\/public\//,
    reason: "a second copy of the web app, beside the app's own page",
  },
  {
    pattern:
      /^app\.asar(\.unpacked)?\/node_modules\/@inkeep\/openknowledge-native-config\/(?!(index\.js|package\.json|native-config\.[^/]+\.node)$)/,
    reason: 'non-runtime native-config package files',
  },
  {
    pattern: /^app\.asar(\.unpacked)?\/node_modules\/@inkeep\/[^/]+\/src\//,
    reason: 'workspace TypeScript sources, which no packaged process loads',
  },
  {
    pattern: /^app\.asar(\.unpacked)?\/(.+\/)?node_modules\/(@slidev|monaco-editor)\//,
    reason:
      'the Slidev package closure (`@slidev/*`, `monaco-editor`) in app.asar or app.asar.unpacked, which no packaged process loads',
    remedy:
      'A production dependency edge packs it, and an electron-builder.yml exclusion would only hide that edge. Find it from inside the OpenKnowledge workspace with `pnpm --filter @inkeep/open-knowledge-desktop --fail-if-no-match why --prod "@slidev/*" monaco-editor` and remove it; a Slidev package the desktop declares itself belongs in devDependencies.',
  },
  {
    pattern: /(^|\/)slidev-toolchain\//,
    reason:
      'a bundled Slidev payload; the Slidev plugin installs it from the npm lockfile in Resources/slidev-plugin',
  },
  {
    pattern: /^slidev-plugin\/(?!(package\.json|package-lock\.json|payload\.mjs)$)/,
    reason: 'Slidev plugin files beyond its npm manifest, lockfile and payload.mjs',
  },
];

const ARCHIVE = 'app.asar/';

const PAGE_COPIES = /^(app|app\.asar(\.unpacked)?\/out\/renderer)\//;

function pagePlace({ electronPlatformName }) {
  return packagedPageRoot('', electronPlatformName).split(sep).join('/');
}

function buildRemedy(place) {
  return `Run \`pnpm run build:desktop\` before packaging: it builds out/renderer with an absolute base, and electron-builder.yml ships that folder as Resources/${place}.`;
}

const WATCHER_REMEDY =
  'Run `node scripts/stage-parcel-watcher.mjs` in packages/desktop before packaging. Without this addon the server watches folders with chokidar, which misses some outside edits.';

export const REQUIRED_BUNDLE_PATHS = [
  { pattern: /^cli\/dist\/cli\.mjs$/, reason: 'cli/dist/cli.mjs' },
  { pattern: /^cli\/project\/openknowledge\.mjs$/, reason: 'cli/project/openknowledge.mjs' },
  {
    pattern: /^app\.asar\.unpacked\/node_modules\/@inkeep\/openknowledge\/dist\/cli\.mjs$/,
    reason: 'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/cli.mjs',
  },
  { pattern: /^desktop-build\.json$/, reason: 'desktop-build.json' },
  {
    pattern: /^app\.asar\/out\/main\/desktop-build\.json$/,
    reason: 'app.asar/out/main/desktop-build.json',
  },
  {
    pattern: /^app\.asar\.unpacked\/node_modules\/@inkeep\/openknowledge-native-config\/index\.js$/,
    reason: "the workspace consumers' native-config loader, unpacked",
  },
  {
    pattern:
      /^app\.asar\.unpacked\/node_modules\/@inkeep\/openknowledge-native-config\/package\.json$/,
    reason: "the workspace consumers' native-config manifest, unpacked",
  },
  {
    pattern: /^app\.asar\/package\.json$/,
    reason: 'app.asar with its package.json',
  },
  {
    pattern: /^app\.asar\/out\/main\/utility\/brain-file-admission\.js$/,
    reason: "the main process's brain file check, inside app.asar",
  },
  {
    pattern:
      /^app\.asar\/node_modules\/@inkeep\/openknowledge-local-brain\/dist\/brain-file-admission\.mjs$/,
    reason: "the brain file check's local-brain entry, inside app.asar",
  },
  {
    pattern: /^app\.asar\.unpacked\/node_modules\/@inkeep\/openknowledge\/dist\/native\/index\.js$/,
    reason: "the main process's native-config loader, unpacked",
  },
  {
    pattern: /^cli\/dist\/native\/index\.js$/,
    reason: "the bundled CLI's native-config loader",
  },
  {
    pattern: /^cli\/node_modules\/@parcel\/watcher\/index\.js$/,
    reason: "the bundled CLI's file watcher",
    remedy: WATCHER_REMEDY,
  },
  {
    pattern: /^cli\/dist\/imported-folder-check-worker\.mjs$/,
    reason: "the bundled CLI's imported folder check worker",
  },
  {
    pattern: /^cli\/dist\/brain-check-helper\.mjs$/,
    reason: "the bundled CLI's brain-check helper",
  },
  {
    pattern:
      /^app\.asar\.unpacked\/node_modules\/@inkeep\/openknowledge\/dist\/brain-check-helper\.mjs$/,
    reason: "the app's brain-check helper",
  },
  {
    pattern: /^locales\/en\/messages\.json$/,
    reason: "the main process's compiled menu catalog",
  },
  {
    pattern: /^slidev-runner\/native-preview\.mjs$/,
    reason: "the cloud slide compiler's runner script",
  },
  {
    pattern: /^slidev-runner\/compile-gate\.mjs$/,
    reason: "the runner's slide compile check",
  },
  {
    pattern: /^slidev-runner\/slidev-path\.mjs$/,
    reason: "the runner's Slidev path helper",
  },
  {
    pattern: /^slidev-runner\/verify\.mjs$/,
    reason: 'the Slidev payload verifier that the plugin install runs',
  },
  {
    pattern: /^slidev-plugin\/package\.json$/,
    reason: "the Slidev plugin's npm manifest",
  },
  {
    pattern: /^slidev-plugin\/package-lock\.json$/,
    reason: "the Slidev plugin's npm lockfile",
  },
  {
    pattern: /^slidev-plugin\/payload\.mjs$/,
    reason: "the Slidev plugin's payload entry",
  },
  {
    pattern: /^LICENSE$/,
    reason: "the About panel's LICENSE, at the Resources root",
  },
  {
    pattern: /^THIRD_PARTY_NOTICES\.md$/,
    reason: "the About panel's THIRD_PARTY_NOTICES.md, at the Resources root",
  },
];

const APP_PAGES = [
  ['index.html', "the app's main page"],
  ['uninstall.html', "the app's uninstall page"],
];

const PAGE_ADDRESS = /\b(?:src|href)=(["'])(.*?)\1/g;

const URL_SCHEME = /^[A-Za-z][A-Za-z\d+.-]*:/;

function isPageRelative(address) {
  return (
    address !== '' &&
    !address.startsWith('/') &&
    !address.startsWith('#') &&
    !URL_SCHEME.test(address)
  );
}

function readPage(resourcesDir, header, page) {
  return page.startsWith(ARCHIVE)
    ? readAsarFile(join(resourcesDir, 'app.asar'), header, page.slice(ARCHIVE.length))
    : readFileSync(join(resourcesDir, page));
}

function findRelativePageAddresses(resourcesDir, header, paths, context) {
  const place = pagePlace(context);
  return APP_PAGES.map(([name]) => `${place}/${name}`)
    .filter((page) => paths.includes(page))
    .flatMap((page) => {
      const html = readPage(resourcesDir, header, page).toString('utf8');
      const pageRelative = [...html.matchAll(PAGE_ADDRESS)]
        .map((match) => match[2])
        .filter(isPageRelative);
      return pageRelative.length === 0
        ? []
        : [{ page, count: pageRelative.length, example: pageRelative[0] }];
    });
}

const spacesAddon = 'out/native/macos-spaces.node';

export function findForbiddenBundlePaths(paths, context) {
  const place = pagePlace(context);
  const forbidden = [
    ...FORBIDDEN_BUNDLE_PATHS,
    {
      matches: (path) => PAGE_COPIES.test(path) && !path.startsWith(`${place}/`),
      reason: `a copy of the app's page that this system does not read; out/renderer ships only as Resources/${place}`,
    },
  ];
  if (context.electronPlatformName !== 'darwin')
    forbidden.push({
      pattern: /^app\.asar(?:\.unpacked)?\/out\/native\/macos-spaces\.node$/,
      reason: 'macOS Spaces addon outside macOS',
    });
  return forbidden.flatMap(({ pattern, matches = (p) => pattern.test(p), reason, remedy }) => {
    const hits = paths.filter(matches);
    return hits.length === 0 ? [] : [{ reason, remedy, count: hits.length, example: hits[0] }];
  });
}

const NATIVE_CONFIG_LOCATIONS = [
  [
    'app.asar.unpacked/node_modules/@inkeep/openknowledge-native-config',
    "the workspace consumers' native-config addon, unpacked",
  ],
  [
    'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/native',
    "the main process's native-config addon, unpacked",
  ],
  ['cli/dist/native', "the bundled CLI's native-config addon"],
  [
    'cli/node_modules/@inkeep/openknowledge-native-config',
    "the bundled CLI's native-config package addon",
  ],
];

const ADDON_SUFFIXES = {
  darwin: { nativeConfig: '', watcher: '' },
  linux: { nativeConfig: '-gnu', watcher: '-glibc' },
  win32: { nativeConfig: '-msvc', watcher: '' },
};

function targetAddons({ electronPlatformName: platform, arch }) {
  const cpu = BUILDER_ARCH_NAMES[arch];
  const cpus = platform === 'darwin' && cpu === 'universal' ? ['x64', 'arm64'] : [cpu];
  if (
    !Object.hasOwn(ADDON_SUFFIXES, platform) ||
    !cpus.every((name) => name === 'arm64' || name === 'x64')
  ) {
    throw new Error(
      `[afterPack] unsupported native addon target platform=${platform} arch=${arch}`,
    );
  }
  const suffix = ADDON_SUFFIXES[platform];
  return cpus.map((name) => ({
    nativeConfig: `native-config.${platform}-${name}${suffix.nativeConfig}.node`,
    watcher: `cli/node_modules/@parcel/watcher-${platform}-${name}${suffix.watcher}/watcher.node`,
  }));
}

function missingRequiredPaths(paths, context) {
  const missing = REQUIRED_BUNDLE_PATHS.filter(
    ({ pattern }) => !paths.some((p) => pattern.test(p)),
  );
  const place = pagePlace(context);
  for (const [name, reason] of APP_PAGES) {
    const page = `${place}/${name}`;
    if (!paths.includes(page))
      missing.push({ reason: `${reason} at Resources/${page}`, remedy: buildRemedy(place) });
  }
  const unpacked = `app.asar.unpacked/${spacesAddon}`;
  if (context.electronPlatformName === 'darwin' && !paths.includes(unpacked))
    missing.push({ reason: unpacked });
  for (const { nativeConfig, watcher } of targetAddons(context)) {
    for (const [dir, reason] of NATIVE_CONFIG_LOCATIONS) {
      const path = `${dir}/${nativeConfig}`;
      if (!paths.includes(path)) missing.push({ reason: `${reason} at Resources/${path}` });
    }
    if (!paths.includes(watcher))
      missing.push({
        reason: `the bundled CLI's file watcher addon at Resources/${watcher}`,
        remedy: WATCHER_REMEDY,
      });
  }
  return missing;
}

export function findMissingBundlePaths(paths, context) {
  return missingRequiredPaths(paths, context).map(({ reason }) => reason);
}

function walk(dir, root, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, root, out);
    else out.push(relative(root, abs).split(sep).join('/'));
  }
  return out;
}

function listBundlePaths(resourcesDir) {
  const asarPath = join(resourcesDir, 'app.asar');
  const onDisk = walk(resourcesDir, resourcesDir, []).filter((p) => p !== 'app.asar');
  const header = existsSync(asarPath) ? readAsarHeader(asarPath) : null;
  const inAsar = header ? listAsarHeaderPaths(header).map((p) => `app.asar/${p}`) : [];
  return { paths: [...onDisk, ...inAsar], header };
}

function withRemedy(line, remedy) {
  return remedy === undefined ? line : `${line}\n    ${remedy}`;
}

function checkBuild(resourcesDir, header, expectedBytes) {
  if (!expectedBytes)
    throw new Error(
      'Missing desktop-build.json expectation. Package through run-electron-builder.mjs.',
    );
  const expected = decodeDesktopBuild(JSON.parse(expectedBytes));
  const outside = readFileSync(join(resourcesDir, 'desktop-build.json'));
  requireMatchingBuild(JSON.parse(outside.toString('utf8')), expected);
  const inside = readAsarFile(
    join(resourcesDir, 'app.asar'),
    header,
    'out/main/desktop-build.json',
  );
  requireMatchingBuild(JSON.parse(inside.toString('utf8')), expected);
  if (!inside.equals(outside)) throw new Error('The two copies of desktop-build.json differ.');
  const cli = readFileSync(join(resourcesDir, 'cli/dist/cli.mjs'));
  const host = readFileSync(
    join(resourcesDir, 'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/cli.mjs'),
  );
  if (
    !cli.length ||
    !cli.equals(host) ||
    !readFileSync(join(resourcesDir, 'cli/project/openknowledge.mjs')).length
  )
    throw new Error('Empty or inconsistent packaged CLI entries.');
}
export function assertPackagedBundle(
  resourcesDir,
  context,
  expectedBytes = process.env.OK_EXPECTED_DESKTOP_BUILD,
) {
  const { paths, header } = listBundlePaths(resourcesDir);
  const forbidden = findForbiddenBundlePaths(paths, context);
  const missing = missingRequiredPaths(paths, context);
  const relativeBase = findRelativePageAddresses(resourcesDir, header, paths, context);
  const problems = [
    ...forbidden.map((v) =>
      withRemedy(
        `  - carries ${v.reason}: ${v.count} path(s), e.g. Resources/${v.example}`,
        v.remedy,
      ),
    ),
    ...missing.map((v) => withRemedy(`  - lacks ${v.reason}`, v.remedy)),
    ...relativeBase.map((v) =>
      withRemedy(
        `  - carries an app bundle built with a relative base: Resources/${v.page} names ${v.count} asset address(es) relative to the page, e.g. ${v.example}`,
        buildRemedy(pagePlace(context)),
      ),
    ),
  ];
  if (problems.length === 0) return checkBuild(resourcesDir, header, expectedBytes);
  const layoutProblem = [...missing, ...forbidden].some((v) => v.remedy === undefined);
  const scope =
    relativeBase.length > 0 || [...missing, ...forbidden].some((v) => v.remedy !== undefined)
      ? ' for each entry above that has no remedy of its own'
      : '';
  const layoutRemedy = layoutProblem
    ? `\nFix the \`files\` / \`extraResources\` / \`asarUnpack\` rules in electron-builder.yml${scope}.`
    : '';
  throw new Error(
    `[afterPack] the packaged app's Resources/ does not have the layout its processes and About panel expect:\n${problems.join('\n')}${layoutRemedy}`,
  );
}
