#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  EXACT_VERSION,
  expandPackagePattern,
  parsePackagePatterns,
} from './check-override-floors.mjs';
import { readJsoncOrError } from './read-jsonc.mjs';

export const GATE_LINE = '7.0';
export const SHIM_LINE = '6.0';
export const TSRS_LINE = '7.1';

const RUNS_TSRS = /(^|[\s&|;(])(?:[^\s&|;()]*\/)?tsrs(\s|$)/;

export function tsrsSupportsPlatform(optionalDependencies, platform, arch) {
  const binaries = Object.keys(optionalDependencies ?? {}).filter((name) =>
    name.startsWith('@tsrs/'),
  );
  if (binaries.length === 0) return null;
  const key = `@tsrs/${platform}-${arch}`;
  return binaries.some((name) => name === key || name.startsWith(`${key}-`));
}

export function checkTsrsPinsAgree(members) {
  const pinned = members.filter(
    ({ scripts, tsrsDeclared }) =>
      tsrsDeclared &&
      EXACT_VERSION.test(tsrsDeclared) &&
      Object.values(scripts ?? {}).some((body) => RUNS_TSRS.test(String(body))),
  );
  const versions = new Set(pinned.map(({ tsrsDeclared }) => tsrsDeclared));
  if (versions.size <= 1) return [];
  const listed = pinned.map(({ name, tsrsDeclared }) => `${name}@${tsrsDeclared}`).join(', ');
  return [
    `packages that run \`tsrs\` pin ${versions.size} different exact versions (${listed}). Every typecheck gate must run one compiler build, so pin the same version everywhere.`,
  ];
}

export function checkTsrs({
  name,
  dir,
  scripts,
  tsrsDeclared,
  tsrsResolved,
  tsrsBinVersion,
  tsrsPlatformSupported = null,
}) {
  const runners = Object.entries(scripts ?? {}).filter(([, body]) => RUNS_TSRS.test(String(body)));
  if (runners.length === 0) return [];
  const where = `${name} (${dir})`;
  const listed = runners.map(([script]) => `\`${script}\``).join(', ');
  if (!tsrsDeclared) {
    return [
      `${where} runs \`tsrs\` in ${listed} without declaring tsrs. The binary then resolves by walking up to the workspace root, so this gate checks on whatever tsrs another package happens to install.`,
    ];
  }
  if (!EXACT_VERSION.test(tsrsDeclared)) {
    return [
      `${where} declares tsrs ${tsrsDeclared}, not an exact version. tsrs ships TypeScript prerelease builds, so a range lets an install move the type checker to a different compiler build without a manifest edit.`,
    ];
  }
  if (tsrsResolved !== tsrsDeclared) {
    return [`${where} declares tsrs ${tsrsDeclared} but resolves ${tsrsResolved ?? 'nothing'}.`];
  }
  if (tsrsPlatformSupported === false) return [];
  if (versionLine(tsrsBinVersion) !== TSRS_LINE) {
    return [
      `${where} runs a \`tsrs\` reporting TypeScript ${tsrsBinVersion ?? 'nothing'}, not ${TSRS_LINE}.x.`,
    ];
  }
  return [];
}

const VERSION_LINE = /^(\d+\.\d+)\./;

export function versionLine(version) {
  const m = VERSION_LINE.exec(String(version ?? ''));
  return m ? m[1] : null;
}

export function checkRoot({ binVersion, shimVersion, tsserverBytes }) {
  const violations = [];
  if (versionLine(binVersion) !== GATE_LINE) {
    violations.push(
      `the root \`tsc\` bin reports ${binVersion ?? 'nothing'}, not ${GATE_LINE}.x. The @typescript/native alias is what puts the Go compiler on the root bin path; without it a root-level \`pnpm exec tsc\` silently checks on the shim.`,
    );
  }
  if (versionLine(shimVersion) !== SHIM_LINE) {
    violations.push(
      `the root \`typescript\` package is ${shimVersion ?? 'absent'}, not ${SHIM_LINE}.x. That dependency exists only to supply lib/tsserver.js to typescript-language-server; TypeScript 7 ships no tsserver, so dropping or bumping it sends every language server to a machine-global fallback.`,
    );
  } else if (!(tsserverBytes > 0)) {
    violations.push(
      'the root typescript/lib/tsserver.js is missing or empty. The @typescript/typescript6 compat shim has this shape and is why it cannot be used here.',
    );
  }
  return violations;
}

export function checkMember({ name, dir, declaredRange, resolvedVersion, binVersion, scripts }) {
  const violations = [];
  const where = `${name} (${dir})`;
  if (declaredRange) {
    if (versionLine(resolvedVersion) !== GATE_LINE) {
      violations.push(
        `${where} declares typescript ${declaredRange} but resolves ${resolvedVersion ?? 'nothing'}, not ${GATE_LINE}.x.`,
      );
    }
    if (versionLine(binVersion) !== GATE_LINE) {
      violations.push(
        `${where} runs a \`tsc\` reporting ${binVersion ?? 'nothing'}, not ${GATE_LINE}.x.`,
      );
    }
    return violations;
  }
  const tscScripts = Object.entries(scripts ?? {}).filter(([, body]) =>
    /(^|[\s&|;(])(?:[^\s&|;()]*\/)?(tsc|tsgo)(\s|$)/.test(String(body)),
  );
  for (const [script, body] of tscScripts) {
    violations.push(
      `${where} runs \`tsc\` in its \`${script}\` script (${body}) without declaring typescript. The binary then resolves by walking up to the workspace root, so this gate checks on whatever the root's @typescript/native alias happens to be rather than on a version this package declares, and any typescript API it imports resolves to the root's ${SHIM_LINE}.x language-server shim instead.`,
    );
  }
  return violations;
}

export const SOURCE_CONDITION = '@inkeep/source';

const BASE_TSCONFIG = 'tsconfig.json';

export function outputDirRules(gitignoreText) {
  const names = new Set();
  const prefixes = [];
  const anchored = new Set();
  for (const raw of gitignoreText.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('!') || !line.endsWith('/'))
      continue;
    const rooted = line.startsWith('/');
    const pattern = line.replace(/^\//, '').slice(0, -1);
    if (rooted || pattern.includes('/')) {
      if (!pattern.includes('*')) anchored.add(pattern);
      continue;
    }
    if (pattern.endsWith('-*')) prefixes.push(pattern.slice(0, -1));
    else if (!pattern.includes('*')) names.add(pattern);
  }
  return { names, prefixes, anchored };
}

export const NESTED_BUILD_OUTPUTS = ['packages/native-config/target'];

function outputDirRulesForRoot(root) {
  const gitignore = path.join(root, '.gitignore');
  const rules = outputDirRules(fs.existsSync(gitignore) ? fs.readFileSync(gitignore, 'utf8') : '');
  for (const p of NESTED_BUILD_OUTPUTS) rules.anchored.add(p);
  return rules;
}

function skipsDirectory(rules, name, relativePath) {
  return (
    rules.names.has(name) ||
    rules.prefixes.some((prefix) => name.startsWith(prefix)) ||
    rules.anchored.has(relativePath)
  );
}

export function checkTsconfigConditions(sites) {
  const violations = [];
  const baseConditions = sites.find(([file]) => file === BASE_TSCONFIG)?.[1];
  if (
    !Array.isArray(baseConditions) ||
    baseConditions.length !== 1 ||
    baseConditions[0] !== SOURCE_CONDITION
  ) {
    violations.push(
      `the base tsconfig declares customConditions ${JSON.stringify(baseConditions ?? null)}. Set it to ["${SOURCE_CONDITION}"] so typechecks resolve sibling packages from source.`,
    );
  }
  for (const [file, conditions] of sites) {
    if (file === BASE_TSCONFIG) continue;
    violations.push(
      `${file} declares customConditions ${JSON.stringify(conditions)}. A child tsconfig REPLACES the base array. Remove this key to inherit ["${SOURCE_CONDITION}"] from ${BASE_TSCONFIG}.`,
    );
  }
  return violations;
}

function conditionMap(target) {
  return target && typeof target === 'object' && !Array.isArray(target) ? target : null;
}

function sourceConditionWins(target) {
  const conditions = conditionMap(target);
  return conditions !== null && Object.keys(conditions)[0] === SOURCE_CONDITION;
}

function declaresSourceCondition(node) {
  if (!node || typeof node !== 'object') return false;
  if (!Array.isArray(node) && SOURCE_CONDITION in node) return true;
  return Object.values(node).some(declaresSourceCondition);
}

export function sourceConditionSites(manifest) {
  const exports = manifest?.exports;
  if (!exports || (typeof exports !== 'object' && typeof exports !== 'string')) return null;
  if (typeof exports === 'object' && Object.keys(exports).length === 0) return null;
  const map = conditionMap(exports);
  const subpaths =
    map && Object.keys(map).some((key) => key.startsWith('.'))
      ? Object.entries(map)
      : [['.', exports]];
  const name = manifest.name ?? '(unnamed package)';
  if (typeof manifest.private !== 'boolean') {
    return { name, unclassified: true, total: subpaths.length, missing: [], present: [] };
  }
  return {
    name,
    private: manifest.private,
    total: subpaths.length,
    missing: subpaths.filter(([, target]) => !sourceConditionWins(target)).map(([key]) => key),
    present: subpaths.filter(([, target]) => declaresSourceCondition(target)).map(([key]) => key),
  };
}

export function checkSourceCondition(sites) {
  const violations = [];
  if (sites.length === 0) {
    violations.push(
      `no workspace package declares an \`exports\` subpath. Refusing to report a pass.`,
    );
    return violations;
  }
  for (const site of sites) {
    if (site.unclassified) {
      violations.push(
        `${site.name} declares an \`exports\` field with ${site.total} subpaths but no explicit \`private\` field, so this gate cannot tell which half of the contract applies to it. A private package must resolve every subpath through the "${SOURCE_CONDITION}" condition first, as a conditions map that leads with it, and a published one must carry it on none, and those are opposite requirements. Declare \`private\` rather than leaving this gate to guess.`,
      );
      continue;
    }
    if (site.private && site.missing.length > 0) {
      violations.push(
        `${site.name} is private and ${site.missing.length} of its ${site.total} \`exports\` subpaths (${site.missing.join(', ')}) do not resolve through the "${SOURCE_CONDITION}" condition: each one either omits it, orders another condition ahead of it, is a bare string with no conditions at all, or is a fallback array, whose members this gate does not rank. Conditional exports match in key order. A consumer that misses the source condition can pass against a stale dist.`,
      );
    }
    if (!site.private && site.present.length > 0) {
      violations.push(
        `${site.name} is published and ${site.present.length} of its \`exports\` subpaths (${site.present.join(', ')}) declare the "${SOURCE_CONDITION}" condition. That condition points at src, which is not in the published tarball, so any consumer that enables it resolves to files npm never shipped.`,
      );
    }
  }
  return violations;
}

export function collectViolations(root, members, sourceSites, tsconfigSites, rootMember = null) {
  return [
    ...checkRoot(root),
    ...members.flatMap((member) => checkMember(member)),
    ...[...(rootMember ? [rootMember] : []), ...members].flatMap((member) => checkTsrs(member)),
    ...checkTsrsPinsAgree([...(rootMember ? [rootMember] : []), ...members]),
    ...checkTsconfigConditions(tsconfigSites),
    ...checkSourceCondition(sourceSites),
  ];
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function binVersionOf(dir, program = 'tsc') {
  const bin = path.join(
    dir,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? `${program}.cmd` : program,
  );
  if (!fs.existsSync(bin)) return null;
  try {
    const out = execFileSync(bin, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });
    const m = /Version\s+(\S+)/.exec(out);
    return m ? m[1] : out.trim();
  } catch {
    return null;
  }
}

const TSCONFIG_NAME = /^tsconfig[^/]*\.json$/;

export function tsconfigFiles(root, readdir = fs.readdirSync, rules = outputDirRulesForRoot(root)) {
  const files = [];
  const blind = [];
  const relative = (dir) => path.relative(root, dir).split(path.sep).join('/') || '.';
  const walk = (dir) => {
    let entries;
    try {
      entries = readdir(dir, { withFileTypes: true });
    } catch (error) {
      blind.push(
        `${relative(dir)} could not be listed (${error.message}), so a tsconfig that redirects its program to dist resolution could sit there unseen.`,
      );
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (
          entry.name === 'node_modules' ||
          entry.name.startsWith('.') ||
          skipsDirectory(rules, entry.name, relative(path.join(dir, entry.name)))
        )
          continue;
        walk(path.join(dir, entry.name));
        continue;
      }
      if (TSCONFIG_NAME.test(entry.name)) files.push(relative(path.join(dir, entry.name)));
    }
  };
  walk(root);
  return { files: files.sort(), blind };
}

export function tsconfigConditions(root, files, readConfig = readJsoncOrError) {
  const sites = [];
  const blind = [];
  for (const file of files) {
    const parsed = readConfig(path.join(root, ...file.split('/')));
    if (!parsed.ok) {
      blind.push(parsed.reason);
      continue;
    }
    const options = parsed.value?.compilerOptions;
    if (options && typeof options === 'object' && 'customConditions' in options) {
      sites.push([file, options.customConditions]);
    }
  }
  return { sites, blind };
}

export function probeMember(dir, readManifest = readJson) {
  const manifest = readManifest(path.join(dir, 'package.json'));
  if (!manifest?.name) {
    return {
      blind: `the package.json at ${dir} is unparseable or declares no name, so this package cannot be probed`,
    };
  }
  const declaredRange =
    manifest.devDependencies?.typescript ?? manifest.dependencies?.typescript ?? null;
  return {
    name: manifest.name,
    dir,
    declaredRange,
    resolvedVersion:
      readJson(path.join(dir, 'node_modules', 'typescript', 'package.json'))?.version ?? null,
    binVersion: declaredRange ? binVersionOf(dir) : null,
    scripts: manifest.scripts ?? null,
    ...probeTsrs(dir, manifest),
  };
}

export function probeTsrs(dir, manifest) {
  const tsrsDeclared = manifest?.devDependencies?.tsrs ?? manifest?.dependencies?.tsrs ?? null;
  const resolved = readJson(path.join(dir, 'node_modules', 'tsrs', 'package.json'));
  const tsrsPlatformSupported = resolved
    ? tsrsSupportsPlatform(resolved.optionalDependencies, process.platform, process.arch)
    : null;
  return {
    tsrsDeclared,
    tsrsResolved: resolved?.version ?? null,
    tsrsPlatformSupported,
    tsrsBinVersion:
      tsrsDeclared && tsrsPlatformSupported !== false ? binVersionOf(dir, 'tsrs') : null,
  };
}

export function memberDirs(root, yamlText, onUnparsed, onEmptyPattern) {
  const { patterns, unparsed } = parsePackagePatterns(yamlText);
  for (const line of unparsed) onUnparsed(line);
  const dirs = [];
  for (const pattern of patterns) {
    const expanded = expandPackagePattern(root, pattern);
    if (expanded === null) {
      onUnparsed(pattern);
      continue;
    }
    const withManifest = expanded.filter((dir) => fs.existsSync(path.join(dir, 'package.json')));
    if (withManifest.length === 0) onEmptyPattern(pattern);
    dirs.push(...withManifest);
  }
  if (patterns.length === 0) onEmptyPattern('the packages: block itself');
  return [...new Set(dirs)].sort();
}

function tsrsBinNote(onTsrs) {
  return onTsrs.some((member) => member.tsrsPlatformSupported === false)
    ? `whose ${TSRS_LINE}.x binary line is not checked on ${process.platform}-${process.arch}, where tsrs ships no binary`
    : `reporting ${TSRS_LINE}.x`;
}

export function evaluate({
  root,
  rootSource = null,
  rootProbe,
  members,
  gated,
  sourceSites,
  tsconfigs,
  rootMember = null,
}) {
  const violations = collectViolations(
    rootProbe,
    members,
    sourceSites,
    tsconfigs.sites,
    rootMember,
  );
  const onTsrs = [...(rootMember ? [rootMember] : []), ...members].filter(
    (member) => member.tsrsDeclared,
  );
  if (violations.length === 0) {
    return {
      code: 0,
      violations,
      err: [],
      out: [
        `check-typescript-resolution: OK at ${root}${rootSource === null ? '' : ` [from ${rootSource}]`} (root tsc ${rootProbe.binVersion} over a ${rootProbe.shimVersion} tsserver shim; ${gated.length} of ${members.length} workspace packages declare typescript and all resolve ${GATE_LINE}.x for builds and the API; ${onTsrs.length} packages, the root included, type-check on an exact tsrs pin ${tsrsBinNote(onTsrs)}. ${sourceSites.length} packages declare an \`exports\` field and follow the source condition rule for their publication status; of the ${tsconfigs.files.length} tsconfig files under the root, only ${BASE_TSCONFIG} declares customConditions ["${SOURCE_CONDITION}"])`,
      ],
    };
  }
  return {
    code: 1,
    violations,
    out: [],
    err: [
      'check-typescript-resolution: compiler or source resolution check failed.\n',
      ...violations.map((violation) => `  ${violation}`),
      `\nA compiler-version violation is usually a stale install: run \`pnpm install\` from ${root}, and declare typescript in any package that was added rather than letting resolution walk up to the root shim. A tsrs violation asks for the same exact tsrs version in every package whose scripts run \`tsrs\`: declare it with \`pnpm add -D -E tsrs@<version>\` in that package, then run \`pnpm install\`; a new tsrs release on another TypeScript line also needs TSRS_LINE raised in this script.`,
    ],
  };
}

function main() {
  const rootSource = process.env.OK_RESOLUTION_ROOT ? 'OK_RESOLUTION_ROOT' : null;
  const root = process.env.OK_RESOLUTION_ROOT
    ? path.resolve(process.env.OK_RESOLUTION_ROOT)
    : path.resolve(import.meta.dirname, '..');
  const workspaceFile = path.join(root, 'pnpm-workspace.yaml');
  if (!fs.existsSync(workspaceFile)) {
    console.error(
      `check-typescript-resolution: no pnpm-workspace.yaml beside ${root}. The subtree layout moved.`,
    );
    process.exit(1);
  }
  const blind = [];
  const dirs = memberDirs(
    root,
    fs.readFileSync(workspaceFile, 'utf8'),
    (line) => blind.push(`unrecognised packages: entry ${JSON.stringify(line)}`),
    (pattern) => blind.push(`packages: pattern ${JSON.stringify(pattern)} matched no package.json`),
  );
  const probed = dirs.map((dir) => probeMember(dir));
  for (const entry of probed) {
    if (entry.blind) blind.push(entry.blind);
  }
  if (blind.length > 0) {
    console.error(
      `check-typescript-resolution: cannot enumerate the workspace, so a package could be checked on the wrong compiler unseen. Refusing to report a pass.\n\n  ${blind.join('\n  ')}`,
    );
    process.exit(1);
  }
  const members = probed;
  const gated = members.filter((member) => member.declaredRange);
  if (gated.length === 0) {
    console.error(
      'check-typescript-resolution: no workspace package declares typescript. Refusing to report a pass on an empty corpus.',
    );
    process.exit(1);
  }
  const rootProbe = {
    binVersion: binVersionOf(root),
    shimVersion:
      readJson(path.join(root, 'node_modules', 'typescript', 'package.json'))?.version ?? null,
    tsserverBytes: (() => {
      try {
        return fs.statSync(path.join(root, 'node_modules', 'typescript', 'lib', 'tsserver.js'))
          .size;
      } catch {
        return 0;
      }
    })(),
  };
  const listed = tsconfigFiles(root);
  const declared = tsconfigConditions(root, listed.files);
  const unreadable = [...listed.blind, ...declared.blind];
  if (unreadable.length > 0) {
    console.error(
      `check-typescript-resolution: cannot read a tsconfig this gate has to inspect, so a resolution violation could pass unseen. Refusing to report a pass.\n\n  ${unreadable.join('\n  ')}`,
    );
    process.exit(1);
  }
  const sourceSites = dirs
    .map((dir) => sourceConditionSites(readJson(path.join(dir, 'package.json'))))
    .filter((site) => site !== null);
  const { code, out, err } = evaluate({
    root,
    rootSource,
    rootProbe,
    members,
    gated,
    sourceSites,
    tsconfigs: { files: listed.files, sites: declared.sites },
    rootMember: probeMember(root),
  });
  for (const line of out) console.log(line);
  for (const line of err) console.error(line);
  if (code !== 0) process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
