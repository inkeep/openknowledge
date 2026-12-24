import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readReleasedAppMajor } from '../.github/scripts/resolve-cloud-app-version.mjs';
import { isReleaseChangeset, loadChangesets } from './changeset-versions.mjs';
import { preMovePath } from './pre-move-path.mjs';

const OK_ROOT = fileURLToPath(new URL('..', import.meta.url));

export class AppMajorReadError extends Error {}

export const BREAKING_PREFIX = 'breaking-';

function describeRun(run) {
  if (run.error) return `could not start: ${run.error.message}`;
  const outcome = run.signal ? `was stopped by ${run.signal}` : `exited ${run.status}`;
  const stderr = run.stderr?.trim();
  return stderr ? `${outcome}: ${stderr}` : outcome;
}

export function breakingBump() {
  return 'minor';
}

export function isBreakingBump(type) {
  return type === breakingBump();
}

export function declaringNotes(releasedMajor, changesets) {
  return changesets
    .filter(
      ({ file, releases }) =>
        isReleaseChangeset(file) &&
        (releasedMajor === 0 || file.startsWith(BREAKING_PREFIX)) &&
        releases.some(({ type }) => isBreakingBump(type)),
    )
    .map(({ file }) => file);
}

export function appMajors(releasedMajor, changesets) {
  const eligible = changesets.filter(({ file }) => isReleaseChangeset(file));
  const major = eligible.some(({ releases }) => releases.some(({ type }) => type === 'major'));
  return {
    baseMajor: releasedMajor,
    headMajor: major ? releasedMajor + 1 : releasedMajor,
    declaresBreak: declaringNotes(releasedMajor, changesets).length > 0,
  };
}

function gitAt(root, env, args) {
  return spawnSync('git', args, { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function changesetsAt(base, root, env, pathspec) {
  const listed = gitAt(root, env, ['ls-tree', '-z', '--name-only', base, '--', pathspec]);
  if (listed.error || listed.status !== 0)
    throw new AppMajorReadError(
      `Could not list .changeset at ${base}: git ls-tree ${describeRun(listed)}`,
    );
  return listed.stdout
    .split('\0')
    .filter(Boolean)
    .map((line) => basename(line));
}

function preMoveChangesetsAt(base, root, env) {
  const prefix = gitAt(root, env, ['rev-parse', '--show-prefix']);
  if (prefix.error || prefix.status !== 0)
    throw new AppMajorReadError(
      `Could not locate ${root} in its repository: git rev-parse ${describeRun(prefix)}`,
    );
  const earlier = preMovePath(`${prefix.stdout.trim()}.changeset`);
  return earlier === null ? [] : changesetsAt(base, root, env, `:/${earlier}/`);
}

export function addedChangesets(base, { root = OK_ROOT, env = process.env } = {}) {
  const current = changesetsAt(base, root, env, '.changeset/');
  const atBase = new Set(current.length > 0 ? current : preMoveChangesetsAt(base, root, env));
  return unreleasedChangesets(atBase, root);
}

export function unreleasedChangesets(atBase, root = OK_ROOT) {
  const { parse } = loadChangesets(OK_ROOT);
  return readdirSync(join(root, '.changeset'))
    .filter((file) => isReleaseChangeset(file) && !atBase.has(file))
    .map((file) => {
      try {
        return { file, ...parse(readFileSync(join(root, '.changeset', file), 'utf8')) };
      } catch (failure) {
        throw new AppMajorReadError(
          `Changesets cannot read .changeset/${file}: ${failure.message.split('\n')[0]}`,
        );
      }
    });
}

export function appMajorsAt(base, log, root = OK_ROOT) {
  let released;
  try {
    released = readReleasedAppMajor();
  } catch (failure) {
    throw new AppMajorReadError(failure.message);
  }
  const majors = appMajors(released.major, addedChangesets(base, { root }));
  log(
    `The newest stable release is ${released.tag}, app major ${majors.baseMajor}; this change is app major ${majors.headMajor}${majors.declaresBreak ? ` and adds a \`${breakingBump()}\` changeset, which declares a break` : ''}.`,
  );
  return majors;
}

export function undeclaredBreakAdvice(baseMajor) {
  const floor =
    baseMajor === 0
      ? 'Before 1.0 a minor can make OpenKnowledge Cloud refuse every older app until it updates.'
      : 'From 1.0 a minor does not raise the Cloud app floor.';
  return `If the break is intended, add a \`minor\` changeset to this change named \`.changeset/breaking-<name>.md\` with \`'@inkeep/openknowledge': minor\` in its front matter and get a second sign-off. A note with \`.private.\` in its name cannot declare a break. Never use \`major\`. ${floor} See .changeset/README.md.`;
}
