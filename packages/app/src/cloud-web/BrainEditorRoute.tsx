import { useMatch, useParams, useRouter } from '@tanstack/react-router';
import { use, useLayoutEffect } from 'react';
import { useDocumentContext } from '@/editor/DocumentContext';
import { useEditorTitle } from '@/editor/document-title';
import { BrainEditorSurface } from './BrainEditorSurface';
import { BrainShown } from './BrainShown';
import { registerBrainEditorRoute } from './brain-switch';
import { useFileAccess } from './file-access';
import { SetEditorTitleContext } from './ShellDocumentTitle';
import { shellBrainPath } from './shell-paths';

export function BrainEditorRoute() {
  const fileAccess = useFileAccess();
  const { workspace, brain } = useParams({ from: '/$workspace/$brain' });
  const editorShown =
    useMatch({ from: '/$workspace/$brain/_editor', shouldThrow: false }) !== undefined;
  const router = useRouter();
  const { activeTarget, getFocusedRoute } = useDocumentContext();
  const setEditorTitle = use(SetEditorTitleContext);
  const showingBrainEditor = editorShown && fileAccess === null;
  const title = useEditorTitle(showingBrainEditor ? activeTarget : null);
  useLayoutEffect(() => {
    if (setEditorTitle === null || title === null) return;
    setEditorTitle(title);
    return () => setEditorTitle(null);
  }, [setEditorTitle, title]);
  const brainPath = shellBrainPath(workspace, brain);
  useLayoutEffect(() => {
    if (editorShown) return registerBrainEditorRoute(router, brainPath, getFocusedRoute);
  }, [editorShown, router, brainPath, getFocusedRoute]);
  return (
    <>
      {showingBrainEditor && <BrainShown brainPath={brainPath} alias={brain} />}
      <BrainEditorSurface editorShown={editorShown} />
    </>
  );
}
