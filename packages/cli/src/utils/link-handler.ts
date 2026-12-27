import { execFile } from 'node:child_process';
import { backgroundWorkingDirectory } from './background-working-directory.ts';
import { withoutOwnRelease } from './own-release-env.ts';

const XDG_MIME_FOUND_NO_APP_ON_KDE = 4;

export function linkHandler(
  scheme: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<string | undefined> {
  const windows = process.platform === 'win32';
  return new Promise((resolve) => {
    execFile(
      windows ? 'reg.exe' : 'xdg-mime',
      windows
        ? ['query', `HKCR\\${scheme}\\shell\\open\\command`, '/ve']
        : ['query', 'default', `x-scheme-handler/${scheme}`],
      {
        cwd: backgroundWorkingDirectory(),
        env: withoutOwnRelease(env),
        timeout,
        killSignal: 'SIGKILL',
        windowsHide: true,
      },
      (error, stdout) => {
        if (!error) resolve(stdout.trim());
        else if (!windows && error.code === XDG_MIME_FOUND_NO_APP_ON_KDE) resolve('');
        else resolve(undefined);
      },
    );
  });
}
