export interface EditorConnection {
  readonly signInSessionId?: string | undefined;
  readonly tabSessionId?: string | undefined;
  readonly socketId: string;
}

export function editorSession(connection: EditorConnection): string {
  const { signInSessionId, tabSessionId, socketId } = connection;
  if (signInSessionId) return `web-${signInSessionId}`;
  return tabSessionId ? `tab-${tabSessionId}` : `ws-${socketId}`;
}

export function isEditorSession(session: string): boolean {
  return /^(?:web|tab|ws)-/.test(session);
}
