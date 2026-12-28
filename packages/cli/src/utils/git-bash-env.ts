export function restoreGitBashEnv(env: NodeJS.ProcessEnv): void {
  for (const name of ['MSYS2_ARG_CONV_EXCL', 'MSYS2_ENV_CONV_EXCL']) {
    const backup = `OK_${name}`;
    const saved = env[backup];
    if (saved === undefined) continue;
    if (saved === 'saved') delete env[name];
    else env[name] = saved.slice('saved='.length);
    delete env[backup];
  }
}
