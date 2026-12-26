import { useLayoutEffect, useRef } from 'react';
import { AppBody } from '@/App';
import { NoteWindowMainActionReceiver } from '@/components/NoteWindowMainActionReceiver';
import { TerminalHostLeavingContext } from '@/lib/terminal-host-leaving';

export function BrainEditorSurface({ editorShown }: { readonly editorShown: boolean }) {
  const leaving = useRef(false);
  // STOP: a layout Effect, so the flag flips before the unmounted editor's passive cleanups read it (TerminalPanel keeps its shell running).
  useLayoutEffect(() => {
    leaving.current = !editorShown;
  }, [editorShown]);
  return (
    <>
      {editorShown && (
        <TerminalHostLeavingContext value={leaving}>
          <AppBody />
        </TerminalHostLeavingContext>
      )}
      <NoteWindowMainActionReceiver editorShown={editorShown} />
    </>
  );
}
