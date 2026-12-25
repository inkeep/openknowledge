/* biome-ignore-all lint/suspicious/noUndeclaredEnvVars: The run evidence controls belong to the invoking process and do not change the task key. */
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { Plugin } from 'vitest/config';
import {
  experimental_getRunnerTask,
  parseCLI,
  type Reporter,
  type TestCase,
  type TestModule,
  type VitestPluginContext,
} from 'vitest/node';
import { testRunProvenance } from './test-run-provenance.ts';
import {
  executed,
  sumAcrossFiles,
  tallyVitestRun,
  type VitestFileTally,
} from './vitest-run-tally.ts';

export const VITEST_RUN_EVIDENCE_OWNER_ENV = 'OK_VITEST_RUN_EVIDENCE_OWNER';

type Vitest = VitestPluginContext['vitest'];

type ShardSplit = { share: string; found: number; files: string[] };

type RunIdentity = {
  package: string | null;
  script: string | null;
  config: string | null;
  split: ShardSplit | null;
};

const shardSplits = new WeakMap<Vitest, ShardSplit>();

export function recordShardSplit(vitest: Vitest, split: ShardSplit): void {
  shardSplits.set(vitest, split);
}

function nearestPackageName(start: string): string | null {
  for (let dir = start; ; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      const { name } = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown };
      return typeof name === 'string' ? name : null;
    }
    if (dirname(dir) === dir) return null;
  }
}

function runIdentity(vitest: Vitest, script: string | null): RunIdentity {
  const { root } = vitest.config;
  const configFile = vitest.vite.config.configFile;
  return {
    package: nearestPackageName(root),
    script,
    config: configFile === undefined ? null : relative(root, configFile).split(sep).join('/'),
    split: shardSplits.get(vitest) ?? null,
  };
}

function escapeData(text: string): string {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function emptyRunAnnotation(
  identity: RunIdentity,
  files: ReadonlyArray<VitestFileTally>,
  root: string,
  testNamePattern: RegExp | undefined,
): string {
  const skipped = sumAcrossFiles(files, (file) => file.skipped);
  const todo = sumAcrossFiles(files, (file) => file.todo);
  const unfinished = sumAcrossFiles(files, (file) => file.unfinished);
  const stopped = sumAcrossFiles(files, (file) => file.stopped);
  const collected = skipped + todo + unfinished + stopped;
  const subject = [
    identity.package ?? `the package at ${root}`,
    identity.script === null ? 'no package script' : `script ${identity.script}`,
    identity.config === null ? 'no config file' : `config ${identity.config}`,
  ].join(', ');
  const counts = [
    `${skipped} skipped, ${todo} todo, ${unfinished} unfinished`,
    ...(stopped > 0 ? [`${stopped} stopped by a failure`] : []),
  ].join(', ');
  const scope = [
    plural(files.length, 'file'),
    ...(testNamePattern === undefined ? [] : [`name filter ${String(testNamePattern)}`]),
  ].join('; ');
  const message = `${subject}: the run executed no test (collected ${collected}: ${counts}; ${scope}). On GitHub Actions a Vitest run must execute a test; make it execute one, or correct the filter or skip that emptied it.`;
  return `::error title=Vitest executed no test::${escapeData(message)}`;
}

type RunEvidenceFiles = { directory: string; report: string; provenance: string };

function runEvidenceFiles(root: string, script: string | null): RunEvidenceFiles {
  const name =
    script === null ? `vitest-direct-${randomUUID()}` : `vitest-${script.replaceAll(':', '-')}`;
  return {
    directory: join(root, 'test-results'),
    report: `${name}.json`,
    provenance: `${name}.provenance.json`,
  };
}

type RunEnd = Parameters<NonNullable<Reporter['onTestRunEnd']>>;

function flagsWithoutFiles(argv: string[]): string[] {
  const { filter } = parseCLI(['vitest', ...argv]);
  return argv.filter((arg) => !filter.includes(arg) && !arg.startsWith('--shard='));
}

type FileRuns = Map<string, { from: number; to?: number }>;

const keyOf = ({ project, moduleId }: TestModule) => `${project.name}\n${moduleId}`;

function workerOf(module: TestModule): number | 'own process' {
  const { project } = module;
  if (project.config.isolate && !project.isBrowserEnabled()) return 'own process';
  return module.diagnostic().concurrencyId;
}

function failureRecord(root: string, fileRuns: FileRuns, ...[testModules, errors, reason]: RunEnd) {
  const nameOf = (file: string) => relative(root, file).split(sep).join('/');
  const unfinished = testModules.flatMap((module) => [...module.children.allTests('pending')]);
  return {
    startedFiles: fileRuns.size,
    args: flagsWithoutFiles(process.argv.slice(2)),
    env: Object.keys(process.env),
    files: testModules.map((module) => ({
      project: module.project.name,
      file: nameOf(module.moduleId),
      worker: workerOf(module),
      ...fileRuns.get(keyOf(module)),
    })),
    failedTests: testModules.flatMap((module) =>
      [...module.children.allTests('failed')].map((testCase) => ({
        project: module.project.name,
        file: nameOf(module.moduleId),
        title: testCase.fullName,
        error: testCase.result().errors?.[0]?.message ?? '',
        pinned: testCase.tags.includes('known-bug'),
      })),
    ),
    failedOutsideTests: [
      ...(reason === 'interrupted' ? ['the run was interrupted'] : []),
      ...unfinished.map((testCase) => `${testCase.fullName} never finished`),
      ...errors.map(({ message }) => message),
      ...testModules
        .flatMap((module) => [module, ...module.children.allSuites()])
        .flatMap((entity) => entity.errors().map(({ message }) => message)),
    ],
  };
}

function writeProvenance(
  files: RunEvidenceFiles,
  identity: RunIdentity,
  nativeRunner: boolean,
  unfiltered: boolean,
  projects: string[],
  failure: ReturnType<typeof failureRecord> | null,
): void {
  const provenance = {
    report: files.report,
    unfiltered,
    projects,
    ...identity,
    ...testRunProvenance(nativeRunner ? process.platform : null),
    ...(failure === null ? {} : { failure }),
  };
  mkdirSync(files.directory, { recursive: true });
  writeFileSync(
    join(files.directory, files.provenance),
    `${JSON.stringify(provenance, null, 2)}\n`,
  );
}

function evidenceReporter(
  vitest: Vitest,
  script: string | null,
  evidence: RunEvidenceFiles,
): Reporter {
  const started = new WeakSet<TestCase>();
  let allCasesSelected = false;
  const fileRuns: FileRuns = new Map();
  return {
    onTestRunStart(specifications) {
      allCasesSelected =
        !vitest.getGlobalTestNamePattern() &&
        !vitest.config.tagsFilter?.length &&
        specifications.every(
          (spec) =>
            !spec.testNamePattern &&
            !spec.testLines?.length &&
            !spec.testTagsFilter?.length &&
            !spec.testIds &&
            !spec.testNames,
        );
    },
    onTestModuleQueued(module) {
      fileRuns.set(keyOf(module), { from: Date.now() });
    },
    onTestModuleEnd(module) {
      const run = fileRuns.get(keyOf(module));
      if (run) run.to = Date.now();
    },
    onTestCaseReady(testCase) {
      started.add(testCase);
    },
    onTestRunEnd(testModules, errors, reason) {
      const identity = runIdentity(vitest, script);
      const nativeRunner = testModules.every(
        ({ project }) =>
          !project.isBrowserEnabled() &&
          ['forks', 'threads', 'vmForks', 'vmThreads'].includes(project.config.pool),
      );
      const unfiltered =
        allCasesSelected &&
        reason !== 'interrupted' &&
        errors.length === 0 &&
        testModules.every((module) => {
          const task = experimental_getRunnerTask(module);
          return task.type === 'suite' && 'containsOnly' in task && task.containsOnly === false;
        });
      const { root, testNamePattern } = vitest.config;
      const failure =
        process.env.GITHUB_ACTIONS === 'true' && (reason !== 'passed' || errors.length > 0)
          ? failureRecord(root, fileRuns, testModules, errors, reason)
          : null;
      const projects = [...new Set(testModules.map(({ project }) => project.name))];
      const record = (failed: typeof failure) =>
        writeProvenance(evidence, identity, nativeRunner, unfiltered, projects, failed);
      record(failure);
      if (failure !== null) {
        process.once('uncaughtExceptionMonitor', (crash) =>
          record({
            ...failure,
            failedOutsideTests: [...failure.failedOutsideTests, String(crash)],
          }),
        );
      }
      if (process.env.GITHUB_ACTIONS !== 'true') return;
      const files = tallyVitestRun(testModules, root, started);
      if (sumAcrossFiles(files, executed) > 0) return;
      process.exitCode = 1;
      if (files.length > 0 && files.every((file) => file.failedDuringCollection)) return;
      vitest.logger.log(`\n${emptyRunAnnotation(identity, files, root, testNamePattern)}`);
    },
  };
}

export function vitestRunEvidence(): Plugin {
  return {
    name: 'ok:vitest-run-evidence',
    configureVitest({ vitest }) {
      const eventPath = process.env.OK_TEST_WATCHDOG_FILE_EVENTS;
      delete process.env.OK_TEST_WATCHDOG_FILE_EVENTS;
      if (process.env[VITEST_RUN_EVIDENCE_OWNER_ENV] !== undefined) return;
      process.env[VITEST_RUN_EVIDENCE_OWNER_ENV] = String(process.pid);
      if (eventPath) {
        let writable = true;
        const reportFile = (event: '+' | '-', file: TestModule) => {
          if (!writable) return;
          const name = file.project.name
            ? `${file.project.name}: ${file.relativeModuleId}`
            : file.relativeModuleId;
          try {
            appendFileSync(eventPath, `${event}${name.replace(/[\r\n]/g, encodeURIComponent)}\n`, {
              mode: 0o600,
            });
          } catch (error) {
            writable = false;
            let removal = '';
            try {
              rmSync(eventPath, { force: true });
            } catch (removeError) {
              removal = `; could not remove the incomplete journal: ${removeError}`;
            }
            vitest.logger.warn(
              `\n[ok-test-file:unavailable] ${JSON.stringify(eventPath)}\nCould not record Vitest file activity: ${error}${removal}`,
            );
          }
        };
        vitest.config.reporters.push({
          onTestModuleQueued: (file) => reportFile('+', file),
          onTestModuleEnd: (file) => reportFile('-', file),
        });
      }
      const script = process.env.npm_lifecycle_event || null;
      if (script === null && process.env.GITHUB_ACTIONS !== 'true') return;
      const evidence = runEvidenceFiles(vitest.config.root, script);
      vitest.config.reporters.push(
        ['json', { outputFile: join(evidence.directory, evidence.report) }],
        evidenceReporter(vitest, script, evidence),
      );
    },
  };
}
