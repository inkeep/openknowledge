import { act } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { onTestFinished } from 'vitest';
import { toast } from '@/lib/toast';
import { DocumentEditsContext } from './document-access';
import { openPropertyPage, pageTab } from './extensions/property-page.test-helper';

export function openMarkdownPage(markdown: string, documentPath = 'page.md') {
  onTestFinished(() => toast.clearAll());
  const tab = pageTab(documentPath);
  let setTakesEdits: (takesEdits: boolean) => void = () => {};
  function Page({ children }: { children: ReactNode }) {
    const [takesEdits, set] = useState(true);
    setTakesEdits = set;
    return (
      <DocumentEditsContext value={takesEdits}>
        <tab.PageTab>
          <div style={{ position: 'relative', paddingLeft: 96, width: 800 }}>{children}</div>
        </tab.PageTab>
      </DocumentEditsContext>
    );
  }
  const { editor, saved, otherWriter } = openPropertyPage(documentPath, markdown, (content) => (
    <Page>{content}</Page>
  ));
  return {
    editor,
    saved,
    anotherWriterSaves: otherWriter,
    show: (shown: boolean) => (shown ? tab.comeBack() : tab.leave()),
    stopTakingEdits: () => act(() => setTakesEdits(false)),
  };
}
