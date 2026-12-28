import { expect, test } from 'vitest';
import { editorSession, isEditorSession } from './editor-session.ts';

const socketId = '5f0c';

test.each([
  ['a signed-in browser', { signInSessionId: 's1', tabSessionId: 't1', socketId }, 'web-s1'],
  ['a tab without a sign-in', { tabSessionId: 't1', socketId }, 'tab-t1'],
  ['an app that names no tab', { socketId }, 'ws-5f0c'],
])('what is typed in %s is known as typed', (_where, connection, session) => {
  expect(editorSession(connection)).toBe(session);
  expect(isEditorSession(session)).toBe(true);
});
