import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { renderBanner } from './banner.ts';

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI escape code detection
const ANSI_RE = /\x1b\[[0-9;]*m/;
const VERSION = '0.0.1';

describe('renderBanner', () => {
  test('shows the product, local URL and stop shortcut in the default banner', () => {
    const output = renderBanner({
      name: 'open-knowledge',
      version: VERSION,
      localUrl: 'http://localhost:3000',
    });
    expect(output).toContain('open-knowledge');
    expect(output).toContain(VERSION);
    expect(output).toContain('http://localhost:3000');
    expect(output).toContain('Local:');
    expect(output).not.toContain('Editor:');
    expect(output).not.toContain('API:');
    expect(output).toContain('Ctrl+C');
    expect(output).not.toContain('Open the Editor URL');
    expect(output).toContain('╭');
    expect(output).toContain('╰');
    expect(output).toContain('│');
    expect(output).toContain('─');
  });

  test('labels primary URL as "Editor:" and shows API URL when both are provided', () => {
    const output = renderBanner({
      name: 'open-knowledge',
      version: VERSION,
      localUrl: 'http://localhost:3000',
      apiUrl: 'http://localhost:52345',
    });
    expect(output).toContain('Editor:');
    expect(output).toContain('API:');
    expect(output).toContain('http://localhost:3000');
    expect(output).toContain('http://localhost:52345');
  });

  test('renders next-steps lines when provided', () => {
    const output = renderBanner({
      name: 'open-knowledge',
      version: VERSION,
      localUrl: 'http://localhost:3000',
      nextSteps: ['Open the Editor URL in your browser to start editing.'],
    });
    expect(output).toContain('Open the Editor URL in your browser to start editing.');
    expect(output).toContain('Ctrl+C');
  });

  test('box lines stay consistent width with next-steps lines', () => {
    const output = renderBanner({
      name: 'open-knowledge',
      version: VERSION,
      localUrl: 'http://localhost:3000',
      apiUrl: 'http://localhost:52345',
      nextSteps: ['Open the Editor URL in your browser to start editing.'],
    });
    const stripped = output
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI stripping
      .replace(/\x1b\[[0-9;]*m/g, '')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional OSC 8 hyperlink stripping
      .replace(/\x1b\]8;;[^\x07]*\x07/g, '');
    const lines = stripped.split('\n').filter((l) => l.trim().length > 0);
    const uniqueWidths = [...new Set(lines.map((l) => l.length))];
    expect(uniqueWidths).toHaveLength(1);
  });

  test('box lines have consistent width', () => {
    const output = renderBanner({
      name: 'open-knowledge',
      version: VERSION,
      localUrl: 'http://localhost:3000',
      apiUrl: 'http://localhost:52345',
    });
    const stripped = output
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI stripping
      .replace(/\x1b\[[0-9;]*m/g, '')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional OSC 8 hyperlink stripping
      .replace(/\x1b\]8;;[^\x07]*\x07/g, '');
    const lines = stripped.split('\n').filter((l) => l.trim().length > 0);
    const widths = lines.map((l) => l.length);
    const uniqueWidths = [...new Set(widths)];
    expect(uniqueWidths).toHaveLength(1);
  });
});

describe('banner NO_COLOR behavior', () => {
  test('NO_COLOR=1 produces banner without ANSI codes', () => {
    const output = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        `
        process.env.NO_COLOR = '1';
        delete process.env.FORCE_COLOR;
        const { renderBanner } = require('./src/ui/banner.ts');
        console.log(renderBanner({
          name: 'open-knowledge',
          version: '0.0.1',
          localUrl: 'http://localhost:3000',
        }));
        `,
      ],
      {
        cwd: join(import.meta.dirname, '..', '..'),
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: undefined },
        encoding: 'utf8',
      },
    ).stdout;
    expect(output).not.toMatch(ANSI_RE);
    expect(output).toContain('╭');
    expect(output).toContain('open-knowledge');
    expect(output).toContain('http://localhost:3000');
  });
});
