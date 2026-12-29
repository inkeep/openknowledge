import { relative } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Rolldown, TsdownPlugin } from 'tsdown';

const LIBRARY_ROOTS =
  /packages\/(?:core|server|node-sqlite-host)\/(?:src|dist)\/(?:index|server|host|main)\.[cm]?[jt]s$/;
const HEAVY_MODULES = [
  /(?:^|\/)@modelcontextprotocol\//,
  /(?:^|\/)@napi-rs\/keyring(?:\/|$)/,
  /packages\/server\/(?:src|dist)\/(?:bash\/|mcp\/brain\/(?:handler|tools\/)|(?:storage|brain)-runtime|brain-mcp\.mjs$)/,
  /packages\/cli\/src\/commands\/start\.ts$/,
  /packages\/core\/(?:src|dist)\/(?:markdown\/)?(?:html-to-mdast|html-to-markdown)(?:-[\w-]+)?\.[cm]?[jt]s$/,
  /packages\/cli\/src\/brain\/convert\.private\.ts$/,
  /(?:^|\/)(?:turndown|happy-dom|jsdom)(?:\/|$)/,
];

const GATEWAY_ENTRIES = /packages\/cli\/src\/background-host\/host\/(?:gateway-client|launch)\.ts$/;
const PACKAGE_ROOT = /packages\/(?:core|server)\/(?:src|dist)\/index\.[cm]?[jt]s$/;

function refuse(what: string, rules: readonly RegExp[], modules: readonly string[]): void {
  const violations = modules.filter((id) => rules.some((rule) => rule.test(id)));
  if (violations.length > 0) throw new Error(`Forbidden ${what}:\n${violations.join('\n')}`);
}

export function assertLeanBrainModules(modules: readonly string[]): void {
  refuse('eager project CLI dependencies', [LIBRARY_ROOTS, ...HEAVY_MODULES], modules);
}

function loadedWith(bundle: Rolldown.OutputBundle, files: readonly string[]) {
  const chunks = new Set<string>();
  const modules = new Set<string>();
  const externals = new Set<string>();
  const visit = (name: string): void => {
    if (chunks.has(name)) return;
    const chunk = bundle[name];
    if (chunk?.type !== 'chunk') {
      externals.add(name);
      return;
    }
    chunks.add(name);
    for (const id of Object.keys(chunk.modules)) modules.add(id);
    for (const imported of chunk.imports) visit(imported);
  };
  for (const file of files) visit(file);
  return { chunks, modules, externals };
}

function chunksWith(bundle: Rolldown.OutputBundle, module: RegExp): string[] {
  return Object.values(bundle).flatMap((output) =>
    output.type === 'chunk' && Object.keys(output.modules).some((id) => module.test(id))
      ? [output.fileName]
      : [],
  );
}

const CLI_START = /packages\/cli\/src\/bin\.ts$/;

export function lightEntryGuard(names: readonly string[]): TsdownPlugin {
  return {
    name: 'light-entry',
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk' || !output.isEntry || !names.includes(output.name)) continue;
        const { modules, externals } = loadedWith(bundle, [
          output.fileName,
          ...chunksWith(bundle, CLI_START),
        ]);
        const packages = [
          ...[...modules].filter((id) => id.includes('/node_modules/')),
          ...[...externals].filter((id) => !id.startsWith('node:')),
        ];
        if (packages.length > 0)
          throw new Error(
            `Forbidden packages in the ${output.name} entry, which loads before the command’s program is known:\n${packages.join('\n')}`,
          );
      }
    },
  };
}

const CLI_PROGRAM = /packages\/cli\/src\/cli\.ts$/;

export function packLateParts(): TsdownPlugin {
  return {
    name: 'late-parts-copy',
    generateBundle(_options, bundle) {
      for (const program of chunksWith(bundle, CLI_PROGRAM)) {
        const { chunks } = loadedWith(bundle, [program]);
        const late = Object.values(bundle).flatMap((output) =>
          output.type === 'chunk' && !output.isEntry && !chunks.has(output.fileName)
            ? [[output.fileName, output.code]]
            : [],
        );
        this.emitFile({
          type: 'asset',
          fileName: `${program}.late-parts.gz`,
          source: gzipSync(JSON.stringify(Object.fromEntries(late))),
        });
      }
    },
  };
}

const PROGRAM = /packages\/cli\/src\/brain-cli\.ts$/;

export function helperBundleGuard(): TsdownPlugin {
  return {
    name: 'lean-brain-check-helper',
    generateBundle(_options, bundle) {
      const modules = Object.values(bundle).flatMap((output) =>
        output.type === 'chunk'
          ? [
              ...Object.entries(output.modules).flatMap(([id, { renderedLength }]) =>
                renderedLength > 0 ? [id] : [],
              ),
              ...output.imports,
              ...output.dynamicImports,
            ]
          : [],
      );
      refuse('modules in the brain-check helper', HEAVY_MODULES, modules);
    },
  };
}

export function brainBundleGuard(): TsdownPlugin {
  return {
    name: 'brain-bundle-eager-graph',
    generateBundle(_options, bundle) {
      const entry = Object.values(bundle).find(
        (output) => output.type === 'chunk' && output.isEntry && output.name === 'openknowledge',
      );
      if (entry?.type !== 'chunk') throw new Error('Missing Cloud project CLI entry');
      const { chunks, modules, externals } = loadedWith(bundle, [
        entry.fileName,
        ...chunksWith(bundle, PROGRAM),
      ]);
      assertLeanBrainModules([...modules, ...externals]);
      const nonBuiltin = [...externals].filter((id) => !id.startsWith('node:'));
      if (nonBuiltin.length > 0)
        throw new Error(`Unbundled eager project CLI dependencies: ${nonBuiltin.join(', ')}`);
      const gateway = loadedWith(bundle, chunksWith(bundle, GATEWAY_ENTRIES));
      const roots = [...gateway.modules].filter((id) => PACKAGE_ROOT.test(id));
      if (roots.length > 0)
        throw new Error(
          `Forbidden package roots on the way to the background process:\n${roots.join('\n')}`,
        );
      this.emitFile({
        type: 'asset',
        fileName: 'project-graph.json',
        source: JSON.stringify(
          {
            entry: entry.fileName,
            eagerChunks: [...chunks].sort(),
            eagerModules: [...modules].map((id) => relative(process.cwd(), id)).sort(),
            gatewayModules: [...gateway.modules].map((id) => relative(process.cwd(), id)).sort(),
            externals: [...externals].sort(),
            chunks: Object.values(bundle).flatMap((item) =>
              item.type === 'chunk'
                ? [
                    {
                      file: item.fileName,
                      imports: item.imports,
                      dynamicImports: item.dynamicImports,
                      bytes: Buffer.byteLength(item.code),
                    },
                  ]
                : [],
            ),
          },
          null,
          2,
        ),
      });
    },
  };
}
