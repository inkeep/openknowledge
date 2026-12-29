import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { isInScope } from '../scope.mjs';
import { suppressionDirectivesIn } from '../suppression-directives.mjs';

export function suppressionCensus({ repoRoot, rule, linted }) {
  const sanctionedDirective = new RegExp(
    String.raw`^\s*(?:[?:]\s+)?// oxlint-disable-next-line ok/${rule} -- \S.{20,}$`,
  );
  const oxlint = join(repoRoot, 'node_modules/.bin/oxlint');

  function directivesIn(text) {
    const lines = text.split('\n');
    return suppressionDirectivesIn(text, rule).map(({ line, text: directive, lineComment }) => ({
      line,
      text: directive,
      sanctioned: lineComment && sanctionedDirective.test(lines[line - 1]),
    }));
  }

  function scopedSources() {
    const listed = spawnSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'packages'],
      { cwd: repoRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 },
    );
    expect(listed.error).toBeUndefined();
    expect(listed.status).toBe(0);
    const linting = spawnSync(oxlint, ['-c', 'oxlint.config.ts', '--debug=files', 'packages'], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 256 * 1024 * 1024,
    });
    expect(linting.error).toBeUndefined();
    expect(linting.status, linting.stderr).toBe(0);
    const lintedPaths = new Set(
      linting.stdout.split(/\r?\n/).map((path) => path.replaceAll('\\', '/')),
    );
    return listed.stdout
      .split('\0')
      .filter(
        (path) =>
          linted.test(path) &&
          lintedPaths.has(path) &&
          isInScope(rule, path) &&
          existsSync(join(repoRoot, path)),
      );
  }

  function ruleDirectives(sources) {
    return sources.flatMap((path) =>
      directivesIn(readFileSync(join(repoRoot, path), 'utf8')).map((found) => ({
        path,
        ...found,
      })),
    );
  }

  return { directivesIn, scopedSources, ruleDirectives };
}
