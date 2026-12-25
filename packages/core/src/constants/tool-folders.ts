export const TOOL_FOLDER_VARIABLES = [
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'COPILOT_HOME',
  'PI_CODING_AGENT_DIR',
  'XDG_CONFIG_HOME',
] as const;

export type ToolFolders = Readonly<Partial<Record<(typeof TOOL_FOLDER_VARIABLES)[number], string>>>;
