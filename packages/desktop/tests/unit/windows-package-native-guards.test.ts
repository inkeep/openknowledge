import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import {
  listAsarHeaderPaths,
  MAX_ASAR_HEADER_BYTES,
  readAsarHeader,
} from '../../scripts/lib/asar-header.mjs';
import { writeSyntheticAsar } from '../support/synthetic-asar.test-helper.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '../..');
const packageDirInput = process.env.OK_WIN_PACKAGE_DIR?.trim() ?? '';
const packageDir = packageDirInput === '' ? null : resolve(desktopRoot, packageDirInput);
const packageDirRequired = process.env.OK_WIN_PACKAGE_REQUIRED === '1';

const WIN32_ARCHES = ['win32-x64', 'win32-arm64'] as const;

const PE_MACHINE: Record<(typeof WIN32_ARCHES)[number], number> = {
  'win32-x64': 0x8664,
  'win32-arm64': 0xaa64,
};

const CONPTY_FILES = [
  'conpty.node',
  'conpty_console_list.node',
  'conpty/conpty.dll',
  'conpty/OpenConsole.exe',
] as const;

function peFormatError(binary: Buffer): string | null {
  if (binary.length < 0x40 || binary.readUInt16LE(0) !== 0x5a4d) return 'missing MZ magic';
  const peOffset = binary.readUInt32LE(0x3c);
  if (peOffset + 6 > binary.length || binary.readUInt32LE(peOffset) !== 0x4550) {
    return 'missing PE signature';
  }
  return null;
}

function peMachineType(binary: Buffer): number {
  const formatError = peFormatError(binary);
  if (formatError !== null) throw new Error(`not a PE image: ${formatError}`);
  return binary.readUInt16LE(binary.readUInt32LE(0x3c) + 4);
}

const OPTIONAL_HEADER_MAGIC = { pe32: 0x10b, pe32Plus: 0x20b } as const;
const SECURITY_DIRECTORY_INDEX = 4;
const IMPORT_DIRECTORY_INDEX = 1;
const DELAY_IMPORT_DIRECTORY_INDEX = 13;

function isVisualCppRuntime(name: string): boolean {
  return /^(vcruntime|msvcp|msvcr|concrt|vcomp|vccorlib|vcamp)\d.*\.dll$/i.test(name);
}

function directoryCountOffset(binary: Buffer): number {
  peMachineType(binary);
  const optionalHeader = binary.readUInt32LE(0x3c) + 24;
  const magic = binary.readUInt16LE(optionalHeader);
  if (magic === OPTIONAL_HEADER_MAGIC.pe32Plus) return optionalHeader + 108;
  if (magic === OPTIONAL_HEADER_MAGIC.pe32) return optionalHeader + 92;
  throw new Error(`not a PE image: unknown optional header magic 0x${magic.toString(16)}`);
}

function importedDlls(image: Buffer): Set<string> {
  const countOffset = directoryCountOffset(image);
  const pe = image.readUInt32LE(0x3c);
  const sectionCount = image.readUInt16LE(pe + 6);
  const optionalHeader = pe + 24;
  const sections = optionalHeader + image.readUInt16LE(pe + 20);
  const count = image.readUInt32LE(countOffset);
  if (countOffset + 4 + count * 8 > sections) throw new Error('Truncated PE data directories');
  function fileOffset(rva: number): number {
    for (let i = 0; i < sectionCount; i++) {
      const section = sections + i * 40;
      const offset = rva - image.readUInt32LE(section + 12);
      if (offset >= 0 && offset < image.readUInt32LE(section + 16)) {
        return image.readUInt32LE(section + 20) + offset;
      }
    }
    throw new Error(`Unmapped PE address ${hexWord(rva)}`);
  }

  const names = new Set<string>();
  function readImports(index: number, stride: number, nameOffset: number) {
    if (index >= count) return;
    const directory = countOffset + 4 + index * 8;
    const rva = image.readUInt32LE(directory);
    const size = image.readUInt32LE(directory + 4);
    if (rva === 0 && size === 0) return;
    const start = fileOffset(rva);
    const end = start + size;
    if (end > image.length) throw new Error('Truncated PE import directory');
    for (let descriptor = start; descriptor + stride <= end; descriptor += stride) {
      if (image.subarray(descriptor, descriptor + stride).every((byte) => byte === 0)) return;
      let nameRva = image.readUInt32LE(descriptor + nameOffset);
      if (index === DELAY_IMPORT_DIRECTORY_INDEX && (image.readUInt32LE(descriptor) & 1) === 0) {
        if (image.readUInt16LE(optionalHeader) !== OPTIONAL_HEADER_MAGIC.pe32) {
          throw new Error('Only PE32 supports absolute delay-import addresses');
        }
        nameRva -= image.readUInt32LE(optionalHeader + 28);
      }
      const name = fileOffset(nameRva);
      const terminator = image.indexOf(0, name);
      if (terminator <= name) throw new Error('Invalid PE import name');
      names.add(image.toString('ascii', name, terminator).toLowerCase());
    }
    throw new Error('Unterminated PE import directory');
  }
  readImports(IMPORT_DIRECTORY_INDEX, 20, 12);
  readImports(DELAY_IMPORT_DIRECTORY_INDEX, 32, 4);
  return names;
}

function hasEmbeddedSignature(binary: Buffer): boolean {
  const rvaCountOffset = directoryCountOffset(binary);
  if (binary.readUInt32LE(rvaCountOffset) <= SECURITY_DIRECTORY_INDEX) return false;
  const securityDirectory = rvaCountOffset + 4 + SECURITY_DIRECTORY_INDEX * 8;
  return binary.readUInt32LE(securityDirectory + 4) > 0;
}

function syntheticPe(machine: number): Buffer {
  const buffer = Buffer.alloc(0x90);
  buffer.writeUInt16LE(0x5a4d, 0);
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.writeUInt32LE(0x4550, 0x80);
  buffer.writeUInt16LE(machine, 0x84);
  return buffer;
}

function syntheticImage(magic: number, signatureBytes: number): Buffer {
  const optionalHeader = 0x80 + 24;
  const pe32Plus = magic === OPTIONAL_HEADER_MAGIC.pe32Plus;
  const numberOfRvaAndSizes = optionalHeader + (pe32Plus ? 108 : 92);
  const certificateTable = optionalHeader + (pe32Plus ? 144 : 128);
  const buffer = Buffer.alloc(numberOfRvaAndSizes + 4 + 16 * 8);
  buffer.writeUInt16LE(0x5a4d, 0);
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.writeUInt32LE(0x4550, 0x80);
  buffer.writeUInt16LE(PE_MACHINE['win32-x64'], 0x84);
  buffer.writeUInt16LE(magic, optionalHeader);
  buffer.writeUInt32LE(16, numberOfRvaAndSizes);
  buffer.writeUInt32LE(signatureBytes === 0 ? 0 : buffer.length, certificateTable);
  buffer.writeUInt32LE(signatureBytes, certificateTable + 4);
  return buffer;
}

function walkFiles(root: string): string[] {
  const found: string[] = [];
  const visit = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) visit(path, rel);
      else if (entry.isFile()) found.push(rel);
    }
  };
  visit(root, '');
  return found.sort();
}

type Win32Arch = (typeof WIN32_ARCHES)[number];

const CLI_WATCHER_SCOPE = 'resources/cli/node_modules/@parcel';

const hexWord = (word: number): string => `0x${word.toString(16)}`;

function packageArchitecture(root: string): Win32Arch {
  const machines = new Set(
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.exe$/i.test(entry.name))
      .map((entry) => peMachineType(readFileSync(join(root, entry.name)))),
  );
  const [arch, ...others] = WIN32_ARCHES.filter((candidate) => machines.has(PE_MACHINE[candidate]));
  if (arch === undefined || others.length > 0 || machines.size !== 1) {
    throw new Error(
      `the top-level executables carry PE machine words [${[...machines]
        .sort((left, right) => left - right)
        .map(hexWord)
        .join(', ')}], not one Windows architecture`,
    );
  }
  return arch;
}

const CLI_ENTRY = 'resources/cli/dist/cli.mjs';

function prebuildResolution(root: string, packageName: string): string {
  try {
    const fromCli = createRequire(resolve(root, ...CLI_ENTRY.split('/')));
    return createRequire(fromCli.resolve('@parcel/watcher')).resolve(packageName);
  } catch (error) {
    return `no resolution: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`;
  }
}

function cliWatcherProblems(root: string, own: Win32Arch): string[] {
  return WIN32_ARCHES.flatMap((arch) => {
    const relativePath = `${CLI_WATCHER_SCOPE}/watcher-${arch}/watcher.node`;
    const binary = join(root, ...relativePath.split('/'));
    if (!existsSync(binary)) return arch === own ? [`${relativePath} is missing`] : [];
    const machine = peMachineType(readFileSync(binary));
    if (machine !== PE_MACHINE[arch]) {
      return [
        `${relativePath} is built for PE machine ${hexWord(machine)}, not ${hexWord(PE_MACHINE[arch])}`,
      ];
    }
    if (arch !== own) return [];
    const packageName = `@parcel/watcher-${arch}`;
    const resolved = prebuildResolution(root, packageName);
    return resolved === realpathSync(binary)
      ? []
      : [
          `${packageName} does not resolve to ${relativePath} from the bundled @parcel/watcher (${resolved})`,
        ];
  });
}

const fixtureDirs: string[] = [];
afterEach(() => {
  for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Windows package native guard helpers', () => {
  test('extracts the PE machine word for both shipped architectures', () => {
    expect(peMachineType(syntheticPe(0x8664))).toBe(0x8664);
    expect(peMachineType(syntheticPe(0xaa64))).toBe(0xaa64);
  });

  test('rejects non-PE bytes instead of returning a garbage machine word', () => {
    expect(() => peMachineType(Buffer.from('ELF-not-PE'))).toThrow(/MZ magic/);
    const mzOnly = Buffer.alloc(0x90);
    mzOnly.writeUInt16LE(0x5a4d, 0);
    mzOnly.writeUInt32LE(0x80, 0x3c);
    expect(() => peMachineType(mzOnly)).toThrow(/PE signature/);
  });

  test.each([
    ['PE32+', OPTIONAL_HEADER_MAGIC.pe32Plus],
    ['PE32', OPTIONAL_HEADER_MAGIC.pe32],
  ])('reads the Authenticode certificate table of a %s image', (_format, magic) => {
    expect(hasEmbeddedSignature(syntheticImage(magic, 0x2a8))).toBe(true);
    expect(hasEmbeddedSignature(syntheticImage(magic, 0))).toBe(false);
  });

  test('rejects an image whose optional header is neither PE32 nor PE32+', () => {
    expect(() => hasEmbeddedSignature(syntheticImage(0x107, 0x2a8))).toThrow(/optional header/);
  });

  test('names the redistributable Visual C++ runtime and not the copies Windows ships', () => {
    const redistributable = [
      'vcruntime140.dll',
      'vcruntime140_1.dll',
      'msvcp140.dll',
      'msvcr120.dll',
      'concrt140.dll',
      'vcomp140.dll',
      'vccorlib140.dll',
      'vcamp140.dll',
    ];
    const inbox = ['msvcrt.dll', 'msvcp_win.dll', 'ucrtbase.dll', 'kernel32.dll'];
    expect([...redistributable, ...inbox].filter(isVisualCppRuntime)).toEqual(redistributable);
  });

  test('detects both direct and delay-loaded runtime families in PE32 and PE32+', () => {
    for (const magic of Object.values(OPTIONAL_HEADER_MAGIC)) {
      const header = syntheticImage(magic, 0);
      const image = Buffer.concat([header, Buffer.alloc(512)]);
      const directories = header.length - 16 * 8;
      image.writeUInt16LE(1, 0x86);
      image.writeUInt16LE(header.length - 0x98, 0x94);
      image.writeUInt32LE(0x1000, header.length + 12);
      image.writeUInt32LE(256, header.length + 16);
      image.writeUInt32LE(0x200, header.length + 20);
      image.writeUInt32LE(0x1000, directories + 8);
      image.writeUInt32LE(60, directories + 12);
      image.writeUInt32LE(0x1080, 0x200 + 12);
      image.writeUInt32LE(0x1090, 0x200 + 20 + 12);
      image.write('KERNEL32.dll', 0x280);
      const legacy = magic === OPTIONAL_HEADER_MAGIC.pe32;
      image.write(legacy ? 'CONCRT140.dll' : 'MSVCP140.dll', 0x290);
      image.writeUInt32LE(0x1040, directories + 13 * 8);
      image.writeUInt32LE(64, directories + 13 * 8 + 4);
      if (legacy) image.writeUInt32LE(0x400000, 0x98 + 28);
      image.writeUInt32LE(legacy ? 0 : 1, 0x240);
      image.writeUInt32LE(legacy ? 0x4010a0 : 0x10a0, 0x244);
      image.write(legacy ? 'VCOMP140.DLL' : 'VcRuntime140_1.DLL', 0x2a0);
      expect([...importedDlls(image)].filter(isVisualCppRuntime)).toEqual(
        legacy ? ['concrt140.dll', 'vcomp140.dll'] : ['msvcp140.dll', 'vcruntime140_1.dll'],
      );
    }
  });

  test('walks nested package trees and reports files only, as relative paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-win-native-guard-'));
    fixtureDirs.push(root);
    const nested = join(root, 'prebuilds', 'win32-x64', 'conpty');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'conpty.dll'), 'pe');
    writeFileSync(join(root, 'package.json'), '{}');
    expect(walkFiles(root)).toEqual(['package.json', 'prebuilds/win32-x64/conpty/conpty.dll']);
  });

  test('lists every entry of an asar header, including directories', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-win-native-guard-asar-'));
    fixtureDirs.push(root);
    const asar = join(root, 'app.asar');
    writeSyntheticAsar(asar, {
      files: {
        node_modules: {
          files: {
            'node-pty': {
              files: {
                third_party: { files: { 'winpty.cc': { size: 1, offset: '0' } } },
                'package.json': { size: 2, offset: '1' },
              },
            },
          },
        },
      },
    });
    expect(listAsarHeaderPaths(readAsarHeader(asar))).toEqual([
      'node_modules',
      'node_modules/node-pty',
      'node_modules/node-pty/package.json',
      'node_modules/node-pty/third_party',
      'node_modules/node-pty/third_party/winpty.cc',
    ]);
  });

  test('rejects an asar header length above the shared allocation bound', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-win-native-guard-asar-bound-'));
    fixtureDirs.push(root);
    const asar = join(root, 'app.asar');
    const prefix = Buffer.alloc(16);
    prefix.writeUInt32LE(MAX_ASAR_HEADER_BYTES + 1, 12);
    writeFileSync(asar, prefix);

    expect(() => readAsarHeader(asar)).toThrow(/implausible asar header length/);
  });

  function writeWatcherPrebuild(dir: string, arch: string, machine: number): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: `@parcel/watcher-${arch}`, main: 'watcher.node' }),
    );
    writeFileSync(join(dir, 'watcher.node'), syntheticPe(machine));
  }

  function syntheticWatcherPackage(
    appMachine: number,
    watchers: Partial<Record<Win32Arch, number>>,
  ): string {
    const fixture = mkdtempSync(join(tmpdir(), 'ok-win-native-guard-watcher-'));
    fixtureDirs.push(fixture);
    const root = join(fixture, 'win-unpacked');
    const wrapper = join(root, ...CLI_WATCHER_SCOPE.split('/'), 'watcher');
    mkdirSync(wrapper, { recursive: true });
    writeFileSync(
      join(wrapper, 'package.json'),
      JSON.stringify({ name: '@parcel/watcher', main: 'index.js' }),
    );
    writeFileSync(join(wrapper, 'index.js'), '');
    writeFileSync(join(root, 'OpenKnowledge.exe'), syntheticPe(appMachine));
    for (const [arch, machine] of Object.entries(watchers)) {
      writeWatcherPrebuild(
        join(root, ...CLI_WATCHER_SCOPE.split('/'), `watcher-${arch}`),
        arch,
        machine,
      );
    }
    return root;
  }

  const bothWatchers = {
    'win32-x64': PE_MACHINE['win32-x64'],
    'win32-arm64': PE_MACHINE['win32-arm64'],
  };

  test.each<[string, number, Partial<Record<Win32Arch, number>>, string[]]>([
    ['passes an x64 package carrying both file watchers', 0x8664, bothWatchers, []],
    ['passes an arm64 package carrying both file watchers', 0xaa64, bothWatchers, []],
    [
      'passes an x64 package carrying only its own file watcher',
      0x8664,
      { 'win32-x64': 0x8664 },
      [],
    ],
    [
      'refuses an arm64 package whose bundled CLI carries only the x64 file watcher',
      0xaa64,
      { 'win32-x64': 0x8664 },
      [`${CLI_WATCHER_SCOPE}/watcher-win32-arm64/watcher.node is missing`],
    ],
    [
      'refuses a file watcher built for the other architecture',
      0x8664,
      { 'win32-x64': 0x8664, 'win32-arm64': 0x8664 },
      [
        `${CLI_WATCHER_SCOPE}/watcher-win32-arm64/watcher.node is built for PE machine 0x8664, not 0xaa64`,
      ],
    ],
  ])('%s', (_label, appMachine, watchers, expected) => {
    const root = syntheticWatcherPackage(appMachine, watchers);
    expect(cliWatcherProblems(root, packageArchitecture(root))).toEqual(expected);
  });

  test('refuses a file watcher that the bundled @parcel/watcher cannot resolve by package name', () => {
    const root = syntheticWatcherPackage(0xaa64, bothWatchers);
    rmSync(join(root, ...CLI_WATCHER_SCOPE.split('/'), 'watcher-win32-arm64', 'package.json'));
    const problems = cliWatcherProblems(root, packageArchitecture(root));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^@parcel\/watcher-win32-arm64 does not resolve to resources\/cli\/node_modules\/@parcel\/watcher-win32-arm64\/watcher\.node from the bundled @parcel\/watcher \(/,
    );
  });

  test('refuses a bundled @parcel/watcher whose entry file is missing', () => {
    const root = syntheticWatcherPackage(0xaa64, bothWatchers);
    rmSync(join(root, ...CLI_WATCHER_SCOPE.split('/'), 'watcher', 'index.js'));
    const problems = cliWatcherProblems(root, packageArchitecture(root));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^@parcel\/watcher-win32-arm64 does not resolve to resources\/cli\/node_modules\/@parcel\/watcher-win32-arm64\/watcher\.node from the bundled @parcel\/watcher \(no resolution: Cannot find module '.*[\\/]@parcel[\\/]watcher[\\/]index\.js'/,
    );
  });

  test.each<[string, (path: string) => string]>([
    ['an absolute', (path) => path],
    ['a relative', (path) => relative(process.cwd(), path)],
  ])(
    'refuses a file watcher that resolves to a copy above the package, given %s package root',
    (_spelling, spell) => {
      const withAncestorCopy = (): { root: string; ancestorBinary: string } => {
        const root = syntheticWatcherPackage(0xaa64, bothWatchers);
        const ancestorCopy = join(dirname(root), 'node_modules', '@parcel', 'watcher-win32-arm64');
        writeWatcherPrebuild(ancestorCopy, 'win32-arm64', PE_MACHINE['win32-arm64']);
        return { root, ancestorBinary: join(ancestorCopy, 'watcher.node') };
      };

      const intact = withAncestorCopy().root;
      expect(cliWatcherProblems(spell(intact), packageArchitecture(spell(intact)))).toEqual([]);

      const { root, ancestorBinary } = withAncestorCopy();
      rmSync(join(root, ...CLI_WATCHER_SCOPE.split('/'), 'watcher-win32-arm64', 'package.json'));
      expect(cliWatcherProblems(spell(root), packageArchitecture(spell(root)))).toEqual([
        `@parcel/watcher-win32-arm64 does not resolve to ${CLI_WATCHER_SCOPE}/watcher-win32-arm64/watcher.node from the bundled @parcel/watcher (${realpathSync(ancestorBinary)})`,
      ]);
    },
  );

  test('refuses to name an architecture for top-level executables that disagree', () => {
    const root = syntheticWatcherPackage(0x8664, bothWatchers);
    writeFileSync(join(root, 'helper.exe'), syntheticPe(0xaa64));
    expect(() => packageArchitecture(root)).toThrow(
      /PE machine words \[0x8664, 0xaa64\], not one Windows architecture/,
    );
  });
});

describe('Windows package native guard lane visibility', () => {
  test('reports whether OK_WIN_PACKAGE_DIR enabled the assertive lane', () => {
    if (packageDir === null) {
      expect(packageDirRequired, 'OK_WIN_PACKAGE_DIR is required for this package lane').toBe(
        false,
      );
      console.log(
        '[windows-package-native-guards] OK_WIN_PACKAGE_DIR is unset — packaged-artifact assertions skipped',
      );
      return;
    }
    console.log(`[windows-package-native-guards] checking ${packageDir}`);
    expect(packageDirInput).not.toBe('');
  });
});

describe.skipIf(packageDir === null)('packaged Windows signing coverage', () => {
  const root = packageDir ?? '';
  const files = packageDir === null ? [] : walkFiles(root);
  const loadable = files.filter((file) => /\.(exe|node)$/i.test(file));
  const packagedImports = (file: string): Set<string> => {
    try {
      return importedDlls(readFileSync(join(root, file)));
    } catch (cause) {
      throw new Error(`Cannot read the imports of ${file}: ${String(cause)}`, { cause });
    }
  };
  const isSigned = (file: string): boolean => hasEmbeddedSignature(readFileSync(join(root, file)));
  const appExecutables = loadable.filter((file) => !file.includes('/') && file.endsWith('.exe'));
  const appSigned = appExecutables.length > 0 && appExecutables.every(isSigned);

  test('control: the package carries a top-level app executable and native addons', () => {
    expect(appExecutables, 'no top-level .exe in the package').not.toEqual([]);
    expect(
      loadable.filter((file) => file.endsWith('.node')).length,
      'no .node addons in the package',
    ).toBeGreaterThan(0);
  });

  test('every executable and native addon in the package is a Windows PE image', () => {
    const foreign = loadable
      .map((file) => ({ file, problem: peFormatError(readFileSync(join(root, file))) }))
      .filter(({ problem }) => problem !== null);
    expect(foreign, 'non-Windows binaries in the Windows package').toEqual([]);
  });

  test('ships no Visual C++ runtime imports in executables, libraries or native addons', () => {
    const binaries = files.filter((file) => /\.(exe|dll|node)$/i.test(file));
    expect(appExecutables).not.toEqual([]);
    expect(
      binaries.some((file) => /\.dll$/i.test(file)),
      'no DLLs in package',
    ).toBe(true);
    const asar = readAsarHeader(join(root, 'resources/app.asar'));
    for (const entry of listAsarHeaderPaths(asar)) {
      if (/\.(exe|dll|node)$/i.test(entry)) {
        expect(binaries, `missing unpacked ${entry}`).toContain(
          `resources/app.asar.unpacked/${entry}`,
        );
      }
    }
    for (const tree of ['app.asar.unpacked', 'cli']) {
      const scope = `resources/${tree}/node_modules/@napi-rs`;
      expect(files, `missing keyring wrapper under ${scope}`).toContain(
        `${scope}/keyring/index.js`,
      );
      for (const arch of WIN32_ARCHES) {
        const binding = `${scope}/keyring-${arch}-msvc/keyring.${arch}-msvc.node`;
        expect(binaries, `missing ${binding}`).toContain(binding);
        const manifest = `${scope}/keyring-${arch}-msvc/package.json`;
        expect(files, `missing ${manifest}`).toContain(manifest);
        expect(peMachineType(readFileSync(join(root, binding))), binding).toBe(PE_MACHINE[arch]);
      }
    }
    const offenders = binaries.flatMap((file) => {
      return [...packagedImports(file)]
        .filter(isVisualCppRuntime)
        .map((dll) => `${file} imports ${dll}`);
    });
    console.log(`[windows-package-native-guards] checked imports of ${binaries.length} PE files`);
    expect(offenders).toEqual([]);
  });

  test.skipIf(!appSigned)(
    'a package whose app executable is signed embeds a signature in every executable and native addon',
    () => {
      expect(loadable.filter((file) => !isSigned(file))).toEqual([]);
    },
  );
});

describe.skipIf(packageDir === null)('packaged Windows native-config', () => {
  test('needs no separate Visual C++ runtime', () => {
    const root = packageDir ?? '';
    const arch = packageArchitecture(root);
    const binding = readFileSync(
      join(
        root,
        'resources/app.asar.unpacked/node_modules/@inkeep/openknowledge-native-config',
        `native-config.${arch}-msvc.node`,
      ),
    );
    expect(peMachineType(binding)).toBe(PE_MACHINE[arch]);
    expect(binding.readUInt16LE(binding.readUInt32LE(0x3c) + 24)).toBe(
      OPTIONAL_HEADER_MAGIC.pe32Plus,
    );
    const dependencies = importedDlls(binding);
    expect(dependencies).toContain('kernel32.dll');
    expect([...dependencies].filter(isVisualCppRuntime)).toEqual([]);
  });
});

describe.skipIf(packageDir === null)('packaged Windows SQLite bindings', () => {
  test.each([
    'cli/dist/sqlite-native',
    'app.asar.unpacked/node_modules/@inkeep/openknowledge-sqlite-storage/native',
  ])('every win32 manifest under %s records the digest of the binding beside it', (relative) => {
    const root = join(packageDir ?? '', 'resources', relative);
    const targets = readdirSync(root).filter((name) =>
      /^win32-(arm64|x64)-electron-\d+$/.test(name),
    );
    expect(targets, `no win32 SQLite binding under ${relative}`).not.toEqual([]);
    const stale = targets.filter((target) => {
      const manifest = JSON.parse(readFileSync(join(root, target, 'manifest.json'), 'utf8'));
      const binding = readFileSync(join(root, target, 'better_sqlite3.node'));
      return manifest.sha256 !== createHash('sha256').update(binding).digest('hex');
    });
    expect(stale, 'SQLite native binding failed integrity verification').toEqual([]);
  });
});

describe.skipIf(packageDir === null)('packaged Windows node-pty payload', () => {
  const nodePtyUnpackedRoot = join(
    packageDir ?? '',
    'resources',
    'app.asar.unpacked',
    'node_modules',
    'node-pty',
  );
  const appAsarPath = join(packageDir ?? '', 'resources', 'app.asar');

  test('control: package dir carries an unpacked node-pty tree and an app.asar (a wrong dir cannot pass vacuously)', () => {
    expect(existsSync(nodePtyUnpackedRoot), `no unpacked node-pty at ${nodePtyUnpackedRoot}`).toBe(
      true,
    );
    expect(existsSync(appAsarPath), `no app.asar at ${appAsarPath}`).toBe(true);
    expect(
      walkFiles(nodePtyUnpackedRoot).length,
      'unpacked node-pty tree is empty',
    ).toBeGreaterThan(0);
  });

  test.each(WIN32_ARCHES)(
    '%s prebuild ships arch-correct PE addons with the ConPTY pair beside them',
    (arch) => {
      const archDir = join(nodePtyUnpackedRoot, 'prebuilds', arch);
      for (const name of CONPTY_FILES) {
        const file = join(archDir, name);
        expect(existsSync(file), `missing ${arch}/${name}`).toBe(true);
        expect(peMachineType(readFileSync(file)), `${arch}/${name}: PE machine word`).toBe(
          PE_MACHINE[arch],
        );
      }
    },
  );

  test('unpacked tree carries no debug symbols, foreign prebuilds, or native-build output', () => {
    const offenders = walkFiles(nodePtyUnpackedRoot).filter(
      (file) =>
        file.endsWith('.pdb') ||
        /^(build|third_party)\//.test(file) ||
        (file.startsWith('prebuilds/') && !file.startsWith('prebuilds/win32-')),
    );
    expect(offenders, `pruned paths shipped: ${offenders.slice(0, 10).join(', ')}`).toEqual([]);
  });

  test('app.asar carries node-pty but none of the pruned trees', () => {
    const entries = listAsarHeaderPaths(readAsarHeader(appAsarPath));
    const nodePtyEntries = entries.filter((entry) => entry.startsWith('node_modules/node-pty/'));
    expect(nodePtyEntries.length, 'node-pty absent from app.asar').toBeGreaterThan(0);
    const offenders = nodePtyEntries.filter(
      (entry) =>
        entry.endsWith('.pdb') ||
        /^node_modules\/node-pty\/(build|third_party)(\/|$)/.test(entry) ||
        /^node_modules\/node-pty\/prebuilds\/(?!win32-)/.test(entry),
    );
    expect(offenders, `pruned paths inside app.asar: ${offenders.slice(0, 10).join(', ')}`).toEqual(
      [],
    );
  });

  test('conout worker and its CJS resolution anchors are on the real filesystem', () => {
    for (const rel of [
      'lib/worker/conoutSocketWorker.js',
      'lib/shared/conout.js',
      'package.json',
    ]) {
      expect(
        existsSync(join(nodePtyUnpackedRoot, rel)),
        `missing unpacked node-pty/${rel} — the ConPTY conout worker runs on a worker thread, which cannot load from inside an asar`,
      ).toBe(true);
    }
  });

  test('unpacked node-pty payload stays inside the size budget', () => {
    const bytes = walkFiles(nodePtyUnpackedRoot).reduce(
      (sum, rel) => sum + statSync(join(nodePtyUnpackedRoot, rel)).size,
      0,
    );
    expect(
      bytes,
      'unpacked node-pty exceeds the ~4 MB payload budget — a shipped .pdb or third_party/ tree adds megabytes',
    ).toBeLessThanOrEqual(4 * 1024 * 1024);
  });
});

describe.skipIf(packageDir === null)('packaged Windows file watcher for the bundled CLI', () => {
  const root = packageDir ?? '';

  test('control: the bundled CLI carries the @parcel/watcher wrapper', () => {
    expect(
      existsSync(join(root, ...CLI_WATCHER_SCOPE.split('/'), 'watcher', 'package.json')),
      `no @parcel/watcher wrapper under ${CLI_WATCHER_SCOPE}`,
    ).toBe(true);
  });

  test('carries the file watcher for the package architecture, and every file watcher it carries is built for its own architecture', () => {
    const arch = packageArchitecture(root);
    expect(cliWatcherProblems(root, arch), `${arch} package`).toEqual([]);
  });
});
