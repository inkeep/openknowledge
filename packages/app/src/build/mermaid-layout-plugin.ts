import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, normalizePath, type Plugin, type Rolldown } from 'vite';
import { MERMAID_CONVERTER_PACKAGE } from '../../vite.mermaid-converter.ts';

const converterAdapter = fileURLToPath(new URL('../lib/excalidraw-mermaid.ts', import.meta.url));
const entryPath = 'src/build/mermaid-layout-entry.ts';
const bundledSources = [entryPath, 'src/build/mermaid-plugins.ts', 'src/lib/zod-jitless.ts'];

function isHostConverterImport(id: string, importer: string | undefined) {
  return (
    id === MERMAID_CONVERTER_PACKAGE &&
    normalizePath(importer ?? '') !== normalizePath(converterAdapter)
  );
}

interface AssetFile {
  code: string;
  map: Rolldown.OutputChunk['map'];
  fileName: string;
}

async function bundleOnDemand(root: string, input: string): Promise<AssetFile> {
  const result = await build({
    root,
    configFile: false,
    publicDir: false,
    envDir: false,
    logLevel: 'silent',
    build: {
      write: false,
      modulePreload: false,
      sourcemap: 'hidden',
      rolldownOptions: {
        input,
        preserveEntrySignatures: 'strict',
        output: { format: 'es', codeSplitting: false, comments: { legal: true } },
      },
    },
  });
  if (Array.isArray(result) || !('output' in result))
    throw new Error('Expected a single on-demand diagram build');
  const [chunk, ...rest] = result.output;
  const isMap = ({ fileName }: { fileName: string }) => fileName.endsWith('.map');
  if (!rest.every(isMap) || chunk.imports.length || chunk.dynamicImports.length)
    throw new Error(`Incomplete on-demand diagram file for ${input}`);
  const hash = createHash('sha384').update(chunk.code).digest('hex');
  return { code: chunk.code, map: chunk.map, fileName: `assets/mermaid-part-${hash}.js` };
}

const ON_DEMAND_MODULE =
  /\/@mermaid-js\/plugin-math\/dist\/engine\.js$|\/@iconify-json\/[^/]+\/icons\.json$/;

function loadOnDemand(root: string, files: Map<string, Promise<AssetFile>>): Plugin {
  return {
    name: 'ok:mermaid-on-demand',
    enforce: 'pre',
    async resolveId(specifier, importer, { kind }) {
      if (kind !== 'dynamic-import') return;
      const resolved = await this.resolve(specifier, importer, { kind, skipSelf: true });
      if (!resolved || !ON_DEMAND_MODULE.test(normalizePath(resolved.id))) return;
      const file = files.get(resolved.id) ?? bundleOnDemand(root, resolved.id);
      files.set(resolved.id, file);
      return { id: `./${basename((await file).fileName)}`, external: 'absolute' };
    },
  };
}

async function bundleRenderer(root: string) {
  const entry = normalizePath(join(root, entryPath));
  const packageRequire = createRequire(join(root, 'package.json'));
  const mermaidEntry = normalizePath(packageRequire.resolve('mermaid'));
  const onDemand = new Map<string, Promise<AssetFile>>();
  const result = await build({
    root,
    configFile: false,
    publicDir: false,
    envDir: false,
    logLevel: 'silent',
    plugins: [loadOnDemand(root, onDemand)],
    build: {
      write: false,
      modulePreload: false,
      rolldownOptions: {
        input: entry,
        output: { format: 'iife', codeSplitting: false, comments: { legal: true } },
      },
    },
  });
  if (Array.isArray(result) || !('output' in result))
    throw new Error('Expected a single layout build');
  const { output } = result;
  const chunk = output[0];
  const parts = await Promise.all(onDemand.values());
  const loadable = new Set(parts.map((part) => `./${basename(part.fileName)}`));
  if (
    output.length !== 1 ||
    chunk?.type !== 'chunk' ||
    normalizePath(chunk.facadeModuleId ?? '') !== entry ||
    chunk.imports.length ||
    loadable.size !== 4 ||
    chunk.dynamicImports.some((file) => file !== chunk.fileName && !loadable.has(file)) ||
    !chunk.moduleIds.some((id) => normalizePath(id) === mermaidEntry)
  ) {
    throw new Error('Incomplete diagram layout bundle');
  }
  const hash = createHash('sha384').update(chunk.code);
  const integrity = `sha384-${hash.copy().digest('base64')}`;
  const fileName = `assets/mermaid-layout-${hash.digest('hex')}.js`;
  return { code: chunk.code, integrity, fileName, parts };
}

export function mermaidLayoutPlugin(): Plugin {
  let root: string;
  let base: string;
  let building = false;
  let descriptorId: string;
  let converterEntry: string | undefined;
  let resource: ReturnType<typeof bundleRenderer> | undefined;
  let served: Awaited<ReturnType<typeof bundleRenderer>> | undefined;
  return {
    name: 'ok:mermaid-layout',
    enforce: 'pre',
    async resolveId(id, importer, { kind }) {
      if (this.environment.config.consumer !== 'client') return;
      if (isHostConverterImport(id, importer)) return converterAdapter;
      if (!building || id !== MERMAID_CONVERTER_PACKAGE) return;
      const converter = await this.resolve(id, importer, { kind, skipSelf: true });
      converterEntry = converter?.id;
      return converter;
    },
    configEnvironment(name, config) {
      if ((config.consumer ?? (name === 'client' ? 'client' : 'server')) !== 'client') return;
      return {
        optimizeDeps: {
          include: [MERMAID_CONVERTER_PACKAGE],
          rolldownOptions: {
            plugins: [
              {
                name: 'ok:mermaid-host-imports',
                resolveId(id, importer) {
                  if (isHostConverterImport(id, importer))
                    return { id: converterAdapter, external: 'absolute' };
                },
              },
            ],
          },
        },
      };
    },
    configResolved(config) {
      ({ root, base } = config);
      building = config.command === 'build';
      descriptorId = `${normalizePath(join(root, entryPath))}?layout-asset`;
    },
    async load(id) {
      if (id === converterEntry) {
        const { code, map } = await bundleOnDemand(root, id);
        return { code, map };
      }
      if (id !== descriptorId) return;
      resource ??= bundleRenderer(root);
      const pending = resource;
      let asset: Awaited<typeof pending>;
      try {
        asset = await pending;
      } catch (error) {
        if (resource === pending) resource = undefined;
        throw error;
      }
      if (resource !== pending) throw new Error('Diagram layout inputs changed during preparation');
      served = asset;
      if (building)
        for (const part of asset.parts)
          this.emitFile({ type: 'asset', fileName: part.fileName, source: part.code });
      const url = building
        ? `import.meta.ROLLUP_FILE_URL_${this.emitFile({ type: 'asset', fileName: asset.fileName, source: asset.code })}`
        : JSON.stringify(base + asset.fileName);
      return `export const url = ${url}; export const integrity = ${JSON.stringify(asset.integrity)};`;
    },
    hotUpdate({ file, timestamp }) {
      if (this.environment.name !== 'client') return;
      if (!bundledSources.some((source) => file === normalizePath(join(root, source)))) return;
      resource = undefined;
      const graph = this.environment.moduleGraph;
      const descriptor = graph.getModuleById(descriptorId);
      if (descriptor) {
        graph.invalidateModule(descriptor, new Set(), timestamp, true);
        this.environment.hot.send({ type: 'full-reload' });
        return [];
      }
    },
    configureServer(server) {
      server.watcher.add(bundledSources.map((source) => join(root, source)));
      server.middlewares.use((req, res, next) => {
        const file = served && [served, ...served.parts].find((f) => req.url === base + f.fileName);
        if (!file) return next();
        res.setHeader('content-type', 'text/javascript; charset=utf-8');
        res.setHeader('cache-control', 'public, max-age=31536000, immutable');
        res.end(file.code);
      });
    },
  };
}
