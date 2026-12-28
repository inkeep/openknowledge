/// <reference types="vite/client" />
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RULE_SCOPES } from '../lint-plugins/ok-rules/scope.mjs';

const OK_ROOT = fileURLToPath(new URL('..', import.meta.url));

const LINT_INPUTS = import.meta.glob(
  [
    '../lint-plugins/ok-rules/__fixtures__/*',
    '../lint-plugins/ok-rules/rules/*',
    '../lint-plugins/ok-rules/*.mjs',
    '../oxlint.config.ts',
  ],
  { query: '?raw' },
);

interface OkRulesFixtureDiagnostic {
  code: string;
  position: string;
  message: string;
}

function positionOf(line: number, column: number): string {
  return `${line}:${column}`;
}

function comparePositions(a: OkRulesFixtureDiagnostic, b: OkRulesFixtureDiagnostic): number {
  const [aLine, aColumn] = a.position.split(':').map(Number);
  const [bLine, bColumn] = b.position.split(':').map(Number);
  return (
    a.code.localeCompare(b.code) ||
    aLine - bLine ||
    aColumn - bColumn ||
    a.message.localeCompare(b.message)
  );
}

const OK_RULES_FIXTURES = 'lint-plugins/ok-rules/__fixtures__';
const OUTPUT_LIMIT = 4000;

interface ReportedDiagnostic {
  code?: string;
  message?: string;
  labels?: Array<{ span?: { line?: number; column?: number } }>;
}

const reports = new Map<string, ReportedDiagnostic[]>();

function oxlintBin(): string {
  const manifest = createRequire(import.meta.url).resolve('oxlint/package.json');
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { bin: Record<string, string> };
  return join(dirname(manifest), bin.oxlint);
}

function reportOn(fixtureRel: string): ReportedDiagnostic[] {
  const { error, status, signal, stdout, stderr } = spawnSync(
    process.execPath,
    [oxlintBin(), '-f', 'json', '-c', `${OK_RULES_FIXTURES}/oxlint.fixtures.json`, fixtureRel],
    { cwd: OK_ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
  );
  const output = `stdout: ${stdout?.slice(0, OUTPUT_LIMIT)}\nstderr: ${stderr?.slice(0, OUTPUT_LIMIT)}`;
  if (error || status !== 1 || !stdout.startsWith('{'))
    throw new Error(
      `read-ok-rules-config: oxlint over ${fixtureRel} ${error ? `could not run (${error.message})` : `exited ${status ?? `on signal ${signal}`}`} without the report of a failed lint, so no rule's fires can be read from it. Every fixture carries error-severity fires, so a clean lint exits 1 and prints them.\n${output}`,
    );
  const report = JSON.parse(stdout) as {
    number_of_files?: number;
    diagnostics?: ReportedDiagnostic[];
  };
  if (report.number_of_files !== 1)
    throw new Error(
      `read-ok-rules-config: oxlint linted ${report.number_of_files} files, not ${fixtureRel} alone`,
    );
  return report.diagnostics ?? [];
}

export function lintOkRulesFixture(fixtureRel: string): OkRulesFixtureDiagnostic[] {
  if (!Object.hasOwn(LINT_INPUTS, `../${fixtureRel}`))
    throw new Error(
      `read-ok-rules-config: ${fixtureRel} is not on disk, so no diagnostic can name it`,
    );
  const diagnostics = reports.get(fixtureRel) ?? reportOn(fixtureRel);
  reports.set(fixtureRel, diagnostics);
  return diagnostics
    .map((diagnostic) => {
      const span = diagnostic.labels?.[0]?.span;
      if (typeof diagnostic.code !== 'string') {
        throw new Error(
          `read-ok-rules-config: oxlint reported a diagnostic on ${fixtureRel} that names no rule, so a rule threw while linting it or oxlint could not parse it. oxlint says:\n${diagnostic.message ?? '(no message)'}\nFull diagnostic: ${JSON.stringify(diagnostic)}`,
        );
      }
      if (
        typeof diagnostic.message !== 'string' ||
        typeof span?.line !== 'number' ||
        typeof span.column !== 'number'
      ) {
        throw new Error(
          `read-ok-rules-config: oxlint reported a ${diagnostic.code} diagnostic on ${fixtureRel} without a message or position: ${JSON.stringify(diagnostic)}`,
        );
      }
      return {
        code: diagnostic.code,
        position: positionOf(span.line, span.column),
        message: diagnostic.message,
      };
    })
    .sort(comparePositions);
}

interface OxlintConfig {
  jsPlugins?: Array<string | { name?: string; specifier: string }>;
  rules?: Record<string, unknown>;
}

const OXLINT_CONFIG = 'oxlint.config.ts';
const OK_RULES_INDEX = 'lint-plugins/ok-rules/index.mjs';

type ReadModule = typeof OXLINT_CONFIG | typeof OK_RULES_INDEX;

function required<T>(
  value: T | undefined,
  { module, exportName }: { module: ReadModule; exportName: string },
): T {
  if (value === undefined) {
    throw new Error(
      `read-ok-rules-config: ${module} exposes no \`${exportName}\`. Substituting an empty ` +
        'value would report every rule as unregistered, so this fails loudly instead.',
    );
  }
  return value;
}

async function loadOxlintConfig(repoRoot: string): Promise<OxlintConfig> {
  const url = pathToFileURL(join(repoRoot, OXLINT_CONFIG)).href;
  const mod = (await import(/* @vite-ignore */ url)) as { default?: OxlintConfig };
  return required(mod.default, { module: OXLINT_CONFIG, exportName: 'default export' });
}

export async function readEnabledRuleIds(repoRoot: string): Promise<string[]> {
  const config = await loadOxlintConfig(repoRoot);
  const rules = required(config.rules, { module: OXLINT_CONFIG, exportName: 'rules' });
  return Object.entries(rules)
    .filter(([id, severity]) => /^ok(?:-private)?\//.test(id) && severity === 'error')
    .map(([id]) => id);
}

export async function readJsPluginSpecifiers(repoRoot: string): Promise<string[]> {
  const config = await loadOxlintConfig(repoRoot);
  const jsPlugins = required(config.jsPlugins, { module: OXLINT_CONFIG, exportName: 'jsPlugins' });
  return jsPlugins.map((entry) => (typeof entry === 'string' ? entry : entry.specifier));
}

export async function readRegisteredRuleNames(repoRoot: string): Promise<string[]> {
  const url = pathToFileURL(join(repoRoot, OK_RULES_INDEX)).href;
  const { rules } = (await import(/* @vite-ignore */ url)) as {
    rules?: Record<string, unknown>;
  };
  return Object.keys(required(rules, { module: OK_RULES_INDEX, exportName: 'rules' }));
}

export function readRuleScope(_repoRoot: string, ruleName: string): string[] {
  return [...((RULE_SCOPES as Record<string, string[]>)[ruleName] ?? [])];
}
