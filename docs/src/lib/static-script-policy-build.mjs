import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { markdownHandlerForPage } from './markdown-routes.ts';
import { staticBuildId } from './static-build-id.ts';

const manifestName = 'static-script-policy.generated.json';
const maxInlineScriptHashes = 200;
const appRequire = createRequire(import.meta.url);
const assetPrefix = /^((?:\/vc-ap-[a-z0-9]+)?\/_next\/static\/)/;
const htmlTypes = new Set(['application/json', 'application/ld+json']);

function extractScriptSources(html, path, requireEnforceable) {
  const { parse } = appRequire('next/dist/compiled/node-html-parser/index.js');
  const document = parse(html);
  if (requireEnforceable) {
    for (const frame of document.querySelectorAll('iframe[srcdoc]')) {
      if (frame.getAttribute('sandbox')?.split(/\s+/).includes('allow-scripts')) {
        const nested = parse(frame.getAttribute('srcdoc') ?? '');
        if (nested.querySelector('script')) {
          throw new Error(
            `Script-enabled srcdoc requires isolation before CSP enforcement: ${path}`,
          );
        }
      }
    }
  }
  const assets = new Set();
  const hashes = new Set();
  for (const script of document.querySelectorAll('script')) {
    const src = script.getAttribute('src');
    if (src !== undefined) {
      const prefix = assetPrefix.exec(src)?.[1];
      if (!prefix || !new URL(src, 'https://build.invalid').pathname.startsWith(prefix)) {
        throw new Error(`Unrecognized external script in prerendered document ${path}`);
      }
      assets.add(prefix);
    } else if (!htmlTypes.has(script.getAttribute('type')) && script.rawText) {
      const content = script.rawText.replace(/\r\n?/g, '\n');
      hashes.add(`'sha256-${createHash('sha256').update(content).digest('base64')}'`);
    }
  }
  if (!assets.size || !hashes.size || hashes.size > maxInlineScriptHashes) {
    throw new Error(`Unexpected script policy shape in prerendered document ${path}`);
  }
  const alternate = document.querySelector('head link[rel="alternate"][type="text/markdown"]');
  return { assets, hashes: [...hashes], alternate: alternate?.getAttribute('href') };
}

function immutable(route) {
  return (
    route?.initialRevalidateSeconds === false &&
    (route.initialStatus === undefined || route.initialStatus === 200) &&
    route.renderingMode !== 'PARTIALLY_STATIC'
  );
}

function verifiedMarkdown(path, alternate, routes, readOutput) {
  const handler = markdownHandlerForPage(path);
  if (!handler || !immutable(routes[handler])) return false;
  for (const route of [routes[path], routes[handler]]) {
    if (route.response !== 'complete' || route.compute !== 'static') return false;
  }
  const canonical = `https://openknowledge.com${path}`;
  if (alternate !== `${canonical}.md`) return false;
  const markdown = readOutput(handler, '.body');
  return (
    markdown !== undefined &&
    (markdown.status ?? 200) === 200 &&
    markdown.body.trim().length > 0 &&
    markdown.headers?.['content-type']?.split(';')[0] === 'text/markdown' &&
    markdown.headers.link === `<${canonical}>; rel="canonical"`
  );
}

export function prerenderedScriptManifest(routes, readOutput, requireEnforceable = false) {
  const assets = new Set();
  const documents = {};
  const markdownPaths = [];
  for (const [path, route] of Object.entries(routes)) {
    if (!path.startsWith('/') || path.startsWith('/_') || path.includes('[') || !immutable(route)) {
      continue;
    }
    const document = readOutput(path, '.html');
    if (!document || (document.status !== undefined && document.status !== 200)) continue;
    const parsed = extractScriptSources(document.html, path, requireEnforceable);
    for (const prefix of parsed.assets) assets.add(prefix);
    documents[path] = parsed.hashes;
    if (verifiedMarkdown(path, parsed.alternate, routes, readOutput)) markdownPaths.push(path);
  }
  return { assets: [...assets], routes: documents, markdownPaths };
}

function installRuntimeManifest(dist, adapterConfig, content) {
  const manifestFile = resolve(manifestName);
  const trace = join(dist, 'server', 'middleware.js.nft.json');
  const traceContents = JSON.parse(readFileSync(trace, 'utf8'));
  const reference = relative(dirname(resolve(trace)), manifestFile);
  if (!traceContents.files.includes(reference)) {
    writeFileSync(
      trace,
      JSON.stringify({ ...traceContents, files: [...traceContents.files, reference] }),
    );
  }

  if (adapterConfig) {
    const { routes } = JSON.parse(readFileSync(adapterConfig, 'utf8'));
    const middleware = new Set(routes.map((route) => route.middlewarePath).filter(Boolean));
    if (middleware.size === 0) throw new Error('Vercel output has no middleware function');
    for (const path of middleware) {
      const configFile = join(
        dirname(adapterConfig),
        'functions',
        `${path}.func`,
        '.vc-config.json',
      );
      const config = JSON.parse(readFileSync(configFile, 'utf8'));
      if (!config.filePathMap || !config.useWebApi || typeof config.handler !== 'string') {
        throw new Error('Vercel middleware does not declare its Node function file map');
      }
      const entry = posix.join(posix.dirname(config.handler), manifestName);
      config.filePathMap[entry] = entry;
      if (config.fileHashes) {
        config.fileHashes[entry] = createHash('sha256').update(content).digest('hex');
      }
      writeFileSync(configFile, JSON.stringify(config));
    }
  }
  writeFileSync(manifestFile, content);
}

function readAdapterOutput(functions, route, extension) {
  const configFile = resolve(functions, `${route}.prerender-config.json`);
  if (!configFile.startsWith(functions + sep) || !existsSync(configFile)) return undefined;
  const { fallback, initialStatus, initialHeaders, expiration } = JSON.parse(
    readFileSync(configFile, 'utf8'),
  );
  if (typeof fallback !== 'string' || !fallback.endsWith(extension)) return undefined;
  const file = resolve(dirname(configFile), fallback);
  if (!file.startsWith(functions + sep)) {
    throw new Error('Prerendered document escaped Vercel adapter output');
  }
  if (extension === '.body' && (expiration !== false || !existsSync(file))) return undefined;
  return readOutputFile(file, extension, initialStatus, initialHeaders);
}

function readOutputFile(file, extension, status, headers) {
  const content = readFileSync(file, 'utf8');
  return extension === '.body' ? { body: content, status, headers } : { html: content, status };
}

function finalize(dist) {
  const mode = process.env.OK_PUBLIC_CSP_MODE ?? 'report-only';
  if (mode !== 'report-only' && mode !== 'enforce') {
    throw new Error('OK_PUBLIC_CSP_MODE must be report-only or enforce');
  }
  const connectMode = process.env.OK_PUBLIC_CONNECT_CSP_MODE || 'report-only';
  if (connectMode !== 'report-only' && connectMode !== 'enforce') {
    throw new Error('OK_PUBLIC_CONNECT_CSP_MODE must be report-only or enforce');
  }
  if (process.env.VERCEL === '1' && !process.env.VERCEL_DEPLOYMENT_ID) {
    throw new Error('VERCEL_DEPLOYMENT_ID is required to scope the immutable build seed');
  }
  const configFile = join(dist, 'output', 'config.json');
  const adapterConfig = existsSync(configFile) ? configFile : null;
  if (process.env.VERCEL === '1' && process.env.NEXT_ADAPTER_PATH && !adapterConfig) {
    throw new Error('Vercel did not produce the output configuration for the policy manifest');
  }
  const { routes } = JSON.parse(readFileSync(join(dist, 'prerender-manifest.json'), 'utf8'));
  const serverApp = resolve(dist, 'server', 'app');
  const functions = resolve(dist, 'output', 'functions');
  const { markdownPaths, ...manifest } = prerenderedScriptManifest(
    routes,
    (path, extension) => {
      const route = path === '/' ? 'index' : path.slice(1);
      if (adapterConfig) return readAdapterOutput(functions, route, extension);
      const file = resolve(serverApp, `${route}${extension}`);
      if (!file.startsWith(serverApp + sep)) {
        throw new Error('Prerendered document escaped build output');
      }
      if (!existsSync(file)) return undefined;
      const meta = resolve(serverApp, `${route}.meta`);
      const { status, headers } = existsSync(meta) ? JSON.parse(readFileSync(meta, 'utf8')) : {};
      return readOutputFile(file, extension, status, headers);
    },
    mode === 'enforce',
  );
  if (Object.keys(manifest.routes).length === 0) {
    throw new Error('No immutable document script policies generated');
  }
  for (const path of process.argv.slice(3)) {
    if (!Object.hasOwn(manifest.routes, path))
      throw new Error(`Missing static script policy for ${path}`);
  }
  const deploymentHosts = [
    process.env.VERCEL_URL,
    process.env.VERCEL_BRANCH_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
  ].filter((host) => host && /^[a-z0-9.-]+$/.test(host));
  installRuntimeManifest(
    dist,
    adapterConfig,
    JSON.stringify({
      ...manifest,
      mode,
      deploymentHosts,
      discovery: { id: staticBuildId(), paths: markdownPaths },
    }),
  );
  console.log(
    `Generated ${mode} script policies for ${Object.keys(manifest.routes).length} immutable documents ` +
      `and ${markdownPaths.length} verified Markdown alternates`,
  );
}

if (import.meta.main) {
  if (process.argv[2] === 'prepare') {
    writeFileSync(
      manifestName,
      JSON.stringify({ assets: [], routes: {}, mode: 'report-only', deploymentHosts: [] }),
    );
  } else if (process.argv[2] === 'finalize') {
    finalize('.next');
  } else {
    throw new Error('Expected prepare or finalize');
  }
}
