#!/usr/bin/env node
import pkg from '../package.json' with { type: 'json' };

const running = process.versions.node;
const required = pkg.engines.node.replace('>=', '');

if (majorOf(running) < majorOf(required)) {
  process.stderr.write(
    `OpenKnowledge needs Node.js ${required} or later. This is Node.js ${running}, at ${process.execPath}.\n` +
      'Get a newer version from https://nodejs.org/en/download, then try again.\n',
  );
  process.exitCode = 1;
} else {
  await import('./bin.ts');
}

function majorOf(version: string): number {
  return Number(version.split('.')[0]);
}
