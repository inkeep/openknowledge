import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { writeNativeClaudeRecorder } from '../../support/native-claude-recorder.test-helper.ts';
import { boundedRead } from './window-evidence';

const STARTUP_INPUT_FOLDER = 'claude-startup-input';
const STARTUP_INPUT_FILE = 'claude-stdin.bin';
const RECORD_STARTUP_INPUT = 42;
const PASTE_START = '\x1b[200~';
const PASTE_SUBMITTED = '\x1b[201~\r';

export interface WindowsClaude {
  readonly bin: string;
  readonly calls: string;
}

export function writeWindowsClaude(
  { bin, calls }: WindowsClaude,
  { reportAs, inputCalls }: { readonly reportAs: string; readonly inputCalls: readonly number[] },
): void {
  const recorder = 'claude-recorder.cjs';
  const inputFolder = join(bin, STARTUP_INPUT_FOLDER);
  const inputRecorder = writeNativeClaudeRecorder(inputFolder);
  writeFileSync(
    join(bin, recorder),
    [
      "const { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      `const calls = ${JSON.stringify(calls)};`,
      `const inputCalls = ${JSON.stringify(inputCalls)};`,
      `const inputFile = ${JSON.stringify(join(inputFolder, STARTUP_INPUT_FILE))};`,
      "if (process.argv[2] === '--version') {",
      "  console.log('claude 0.0.0-fake');",
      '} else {',
      '  const folder = process.cwd();',
      "  const pin = process.env.OK_BRAIN_ID ?? '';",
      "  const [first = '', second = ''] = (process.env.PATH ?? '').split(';');",
      "  const firstOnPath = existsSync(join(first, 'pwsh.exe')) ? second : first;",
      '  mkdirSync(calls, { recursive: true });',
      '  let index = 0;',
      '  while (existsSync(join(calls, String(index)))) index++;',
      '  const capturesInput = inputCalls.includes(index);',
      '  if (capturesInput && existsSync(inputFile)) unlinkSync(inputFile);',
      '  const record = join(calls, String(index));',
      "  writeFileSync(record + '.partial', [folder, pin, firstOnPath].join('\\0') + '\\0', { flag: 'wx' });",
      "  renameSync(record + '.partial', record);",
      `  console.log('${reportAs}_CWD=[' + folder + ']');`,
      `  console.log('${reportAs}_PIN=[' + pin + ']');`,
      `  console.log('${reportAs}_FIRST_ON_PATH=[' + firstOnPath + ']');`,
      `  if (capturesInput) process.exitCode = ${RECORD_STARTUP_INPUT};`,
      '}',
      '',
    ].join('\n'),
    { flag: 'wx' },
  );
  writeFileSync(
    join(bin, 'claude.cmd'),
    [
      '@echo off',
      `"${process.execPath}" "%~dp0${recorder}" %*`,
      `if not "%ERRORLEVEL%"=="${RECORD_STARTUP_INPUT}" exit /b %ERRORLEVEL%`,
      `"%~dp0${relative(bin, inputRecorder)}"`,
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n'),
    { flag: 'wx' },
  );
}

export async function submitWindowsClaudePrompt(
  { bin, calls }: WindowsClaude,
  {
    page,
    terminal,
    call,
    readTerminal,
  }: {
    readonly page: Page;
    readonly terminal: Locator;
    readonly call: number;
    readonly readTerminal: () => Promise<string>;
  },
): Promise<string> {
  const invocation = `claude invocation ${call}`;
  const inputFile = join(bin, STARTUP_INPUT_FOLDER, STARTUP_INPUT_FILE);
  let input = '';
  try {
    await expect(
      terminal.getByTestId('terminal-manual-submit-notice-banner'),
      `${invocation} never showed the manual-submit banner`,
    ).toBeVisible();
    await terminal.locator('.xterm').click();
    await page.keyboard.press('Enter');
    await expect
      .poll(
        () => {
          if (!existsSync(join(calls, String(call))) || !existsSync(inputFile)) return false;
          input = readFileSync(inputFile, 'utf8');
          return input.startsWith(PASTE_START) && input.endsWith(PASTE_SUBMITTED);
        },
        {
          message: `${invocation} did not produce a complete native recorder frame after Enter`,
          timeout: 45_000,
        },
      )
      .toBe(true);
  } catch (error) {
    const failure = String(error);
    test.info().annotations.push({
      type: 'windows-startup-input-failure',
      description: `${invocation}\n${failure}`,
    });
    const output = await boundedRead(
      readTerminal().then(
        (text) => `Terminal output:\n${text}`,
        (readError: unknown) => `Terminal output unavailable: ${String(readError)}`,
      ),
    );
    throw new Error(
      `${failure}\n${output === 'unanswered' ? 'Terminal output unavailable: renderer did not answer' : output}`,
      { cause: error },
    );
  }
  return input.slice(PASTE_START.length, -PASTE_SUBMITTED.length);
}
