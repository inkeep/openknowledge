import { TOOL_FOLDER_VARIABLES, type ToolFolders } from '@inkeep/openknowledge-core';

type ToolFolderVariable = keyof ToolFolders;

const shellVariable = (variable: ToolFolderVariable) => `OK_SHELL_${variable}`;

export function setShellToolFolders(folders: ToolFolders): void {
  for (const variable of TOOL_FOLDER_VARIABLES) {
    const folder = folders[variable];
    if (folder === undefined) delete process.env[shellVariable(variable)];
    else process.env[shellVariable(variable)] = folder;
  }
}

export function toolFolderEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    TOOL_FOLDER_VARIABLES.map((variable) => [
      variable,
      process.env[variable] ?? process.env[shellVariable(variable)],
    ]),
  );
}
