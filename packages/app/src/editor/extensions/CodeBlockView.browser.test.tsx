import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { act, screen, within } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import { createPortal } from 'react-dom';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import clip from '../../../tests/fixtures/bug-report-video/phone-encoded-short.webm?inline';
import {
  advanceTime,
  clickAndFlush,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { DocumentCodeBlockFidelity } from './code-block';
import { setEditorPath } from './doc-context';

const agents = vi.hoisted(() => ({ hosted: false }));

vi.mock('@/lib/acp/agent-host', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/agent-host')>()),
  desktopHostsAgents: () => agents.hosted,
}));

const CODE = "const greeting = 'hello';\nconsole.log(greeting);";
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

afterEach(() => {
  agents.hosted = false;
  vi.restoreAllMocks();
});

function clipboardAccepts() {
  return vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
}

function clipboardRefuses() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  return vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
}

function failureLine(): Element | null {
  return document.querySelector('p[aria-hidden="true"]');
}

function shown(element: HTMLElement): boolean {
  return element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}

function mountCodeBlock() {
  const editor = new Editor({
    extensions: sharedExtensions.map((extension) =>
      extension.name === 'codeBlock' ? DocumentCodeBlockFidelity : extension,
    ),
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Setup notes' }] },
        {
          type: 'codeBlock',
          attrs: { language: 'javascript' },
          content: [{ type: 'text', text: CODE }],
        },
      ],
    },
  });
  onTestFinished(() => editor.destroy());
  const target = document.createElement('div');
  target.className = 'tiptap-editor-portal-content';
  renderWithI18n(
    <>
      <p>Outside the editor</p>
      <div
        className="tiptap-editor"
        ref={(element) => {
          element?.append(target);
        }}
      />
      {createPortal(<EditorContent editor={editor} />, target)}
    </>,
  );
  return editor;
}

function mountHtmlPreview(editable: boolean, html = '<p>Harvest board</p>') {
  const editor = new Editor({
    extensions: sharedExtensions.map((extension) =>
      extension.name === 'codeBlock' ? DocumentCodeBlockFidelity : extension,
    ),
    editable,
    content: {
      type: 'doc',
      content: [
        {
          type: 'codeBlock',
          attrs: { language: 'html', meta: 'preview w=480px h=200px' },
          content: [{ type: 'text', text: html }],
        },
      ],
    },
  });
  onTestFinished(() => editor.destroy());
  setEditorPath(editor, 'fishing-log/page');
  renderWithI18n(<EditorContent editor={editor} />);
}

test('a local video renders in the opaque preview without granting pixel or fetch access', async () => {
  const pathname = '/fishing-log/assets/clip.webm';
  await commands.servePathBytes({
    pathname,
    contentType: 'video/webm',
    body: { base64: clip.split(',')[1] },
  });
  onTestFinished(() => commands.stopServingPathBytes());
  const videoResult = Promise.withResolvers<unknown>();
  const reports: unknown[] = [];
  const receive = (event: MessageEvent) => {
    if (event.source !== document.querySelector('iframe')?.contentWindow) return;
    if (event.data?.videoResult) videoResult.resolve(event.data.videoResult);
    if (event.data?.okPreviewCspViolation) reports.push(event.data.okPreviewCspViolation);
  };
  window.addEventListener('message', receive);
  onTestFinished(() => window.removeEventListener('message', receive));
  mountHtmlPreview(
    false,
    `<video src="assets/clip.webm" preload="auto"></video>
    <script>
      const video = document.querySelector('video');
      video.onerror = () => parent.postMessage({videoResult: video.src}, '*');
      video.onloadeddata = function readPixel() {
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(video, 0, 0);
        let result = 'readable';
        try {
          const [, , , alpha] = ctx.getImageData(0, 0, 1, 1).data;
          if (alpha === 0) return requestAnimationFrame(readPixel);
        } catch (error) { result = error.name; }
        parent.postMessage({videoResult: [video.currentSrc, result]}, '*');
      };
      addEventListener('message', event => {
        if (event.data === 'probe') fetch(video.src).catch(() => {});
      });
    </script>`,
  );
  expect(await videoResult.promise).toEqual([location.origin + pathname, 'SecurityError']);
  expect(reports).toEqual([]);
  expect(screen.queryByRole('button', { name: 'Dismiss notice' })).toBeNull();
  document.querySelector('iframe')?.contentWindow?.postMessage('probe', '*');
  await expect.poll(() => reports[0]).toMatchObject({ blocked: [{ directive: 'connect-src' }] });
  expect(await screen.findByRole('button', { name: 'Dismiss notice' })).toBeInTheDocument();
});

function resizeHandles(): HTMLElement[] {
  return screen.queryAllByRole('button', { name: /^Resize /, hidden: true });
}

async function copyCodeButton() {
  return vi.waitFor(() => screen.getByRole('button', { name: 'Copy code' }));
}

async function pointAtCodeBlock() {
  await userEvent.hover(screen.getByRole('code'));
}

describe('CodeBlockView copy control', () => {
  test('copying confirms "Copied" at the control and writes the code exactly', async () => {
    const write = clipboardAccepts();
    mountCodeBlock();
    const button = await copyCodeButton();

    await pointAtCodeBlock();
    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Copied'));
    expect(write).toHaveBeenCalledWith(CODE);
    expect(screen.getByRole('button', { name: 'Copy code' })).toBe(button);
  });

  test('a refused copy selects the code in the editor and says under it to copy it with the shortcut', async () => {
    clipboardRefuses();
    mountCodeBlock();
    const button = await copyCodeButton();
    expect(window.getSelection()?.toString()).not.toBe(CODE);

    await pointAtCodeBlock();
    await userEvent.click(button);

    await vi.waitFor(() =>
      expect(screen.getByRole('status')).toMatchTextContent(MANUAL_COPY_INSTRUCTION),
    );
    expect(failureLine()).toMatchTextContent(MANUAL_COPY_INSTRUCTION);
    expect(button).toHaveAttribute('data-copy-state', 'failed');
    expect(window.getSelection()?.toString()).toBe(CODE);
  });

  test('editing the code clears a refused copy and the line under the block', async () => {
    clipboardRefuses();
    const editor = mountCodeBlock();
    const button = await copyCodeButton();
    await pointAtCodeBlock();
    await userEvent.click(button);
    await vi.waitFor(() => expect(failureLine()).toMatchTextContent(MANUAL_COPY_INSTRUCTION));

    act(() => {
      editor.commands.command(({ tr }) => {
        tr.insertText(' // edited', tr.doc.content.size - 1);
        return true;
      });
    });

    expect(editor.state.doc.child(1).textContent).toBe(`${CODE} // edited`);
    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: 'Copy code' })).not.toHaveAttribute(
        'data-copy-state',
      ),
    );
    expect(failureLine()).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  test('the toolbar stays shown while "Copied" shows, then hides again with nothing pointing at it', async () => {
    clipboardAccepts();
    mountCodeBlock();
    const button = await copyCodeButton();
    await userEvent.hover(screen.getByText('Outside the editor'));
    await vi.waitFor(() => expect(shown(button)).toBe(false));

    useControlledTime();
    await clickAndFlush(button);

    expect(screen.getByRole('status')).toHaveTextContent('Copied');
    await vi.waitFor(() => expect(shown(button)).toBe(true));
    await advanceTime(1500);
    expect(screen.getByRole('status').textContent).toBe('');
    await vi.waitFor(() => expect(shown(button)).toBe(false));
  });
});

describe('CodeBlockView comment control', () => {
  test('is a plain comment button when comments cannot reach an agent', async () => {
    mountCodeBlock();

    const button = await screen.findByTestId('ok-codeblock-ask-ai-btn');
    expect(button).toHaveAccessibleName('Comment on this code block');
    expect(button.querySelector('.lucide-message-square')).not.toBeNull();
    expect(button.querySelector('.lucide-sparkles')).toBeNull();
  });

  test('offers to ask AI when the desktop app can run agents from comments', async () => {
    agents.hosted = true;
    mountCodeBlock();

    const button = await screen.findByTestId('ok-codeblock-ask-ai-btn');
    expect(button).toHaveAccessibleName('Comment or ask AI about this code block');
    expect(button.querySelector('.lucide-sparkles')).not.toBeNull();
  });
});

test('Delete code block takes the block out of the page and leaves the text around it', async () => {
  mountCodeBlock();
  const remove = await screen.findByRole('button', { name: 'Delete code block' });

  await pointAtCodeBlock();
  await userEvent.click(remove);

  await expect.poll(() => screen.queryByRole('code')).toBeNull();
  expect(screen.getByText('Setup notes')).toBeVisible();
});

test('an HTML block changes between its preview and its source from the block’s toolbar', async () => {
  mountHtmlPreview(true);
  await screen.findByTitle('HTML preview');

  await userEvent.click(screen.getByRole('button', { name: 'Hide HTML preview' }));
  await expect.poll(() => screen.queryByTitle('HTML preview')).toBeNull();

  await userEvent.click(screen.getByRole('button', { name: 'Show HTML preview' }));
  expect(await screen.findByTitle('HTML preview')).toBeVisible();
});

describe('CodeBlockView HTML preview resizing', () => {
  test('a person who can edit the page gets resize handles on the preview', async () => {
    mountHtmlPreview(true);
    await vi.waitFor(() => screen.getByTitle('HTML preview'));
    expect(resizeHandles().length).toBeGreaterThan(0);
  });

  test('a person who can only view the page gets no resize handles on the preview', async () => {
    mountHtmlPreview(false);
    await vi.waitFor(() => screen.getByTitle('HTML preview'));
    expect(resizeHandles()).toEqual([]);
  });
});

describe('CodeBlockView on an indented block', () => {
  const INDENTED_SOURCE = 'Setup notes\n\n    console.log(greeting);\n';
  const extensions = sharedExtensions.map((extension) =>
    extension.name === 'codeBlock' ? DocumentCodeBlockFidelity : extension,
  );
  const markdown = new MarkdownManager({ extensions });

  async function mountCodeBlock(source = INDENTED_SOURCE) {
    const editor = new Editor({ extensions, content: markdown.parse(source) });
    onTestFinished(() => editor.destroy());
    renderWithI18n(<EditorContent editor={editor} />);
    await vi.waitFor(() => screen.getByRole('combobox', { name: /^Code block language:/ }));
    expect(markdown.serialize(editor.getJSON())).toBe(source);
    return editor;
  }

  test('choosing a language keeps it by writing the block with fences, and the list opens on it next time', async () => {
    const editor = await mountCodeBlock();
    await pointAtCodeBlock();
    await userEvent.click(screen.getByRole('combobox', { name: /^Code block language:/ }));
    await vi.waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Filter languages' })).toHaveFocus(),
    );
    await userEvent.keyboard('javascript');
    await userEvent.keyboard('{Enter}');

    await vi.waitFor(() =>
      expect(markdown.serialize(editor.getJSON())).toContain(
        '```javascript\nconsole.log(greeting);\n```',
      ),
    );

    await vi.waitFor(() => expect(editor.isFocused).toBe(true));
    await pointAtCodeBlock();
    await userEvent.click(screen.getByRole('combobox', { name: /^Code block language:/ }));
    await vi.waitFor(() => {
      const current = screen.getByRole('option', { selected: true });
      expect(current).toHaveTextContent('JavaScript');
      expect(document.activeElement).toHaveAttribute('aria-activedescendant', current.id);
    });
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await vi.waitFor(() => expect(markdown.serialize(editor.getJSON())).toContain('```json\n'));
  });

  test('choosing Plain for a previewed HTML block drops the preview and keeps the title as written', async () => {
    const editor = await mountCodeBlock("```html preview title=Bob's\n<p>Harvest board</p>\n```\n");
    await userEvent.hover(await screen.findByTitle('HTML preview'));
    await userEvent.click(screen.getByRole('combobox', { name: /^Code block language:/ }));
    await vi.waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Filter languages' })).toHaveFocus(),
    );
    await userEvent.keyboard('plain{Enter}');

    await vi.waitFor(() =>
      expect(markdown.serialize(editor.getJSON())).toBe(
        "``` title=Bob's\n<p>Harvest board</p>\n```\n",
      ),
    );
  });

  test.each([
    { block: 'an indented block', source: INDENTED_SOURCE },
    { block: 'a js block', source: '```js\nconsole.log(greeting);\n```\n' },
    { block: 'a text block', source: '```text\nconsole.log(greeting);\n```\n' },
  ])(
    'Enter with nothing typed in the language list leaves $block as written',
    async ({ source }) => {
      const editor = await mountCodeBlock(source);
      await pointAtCodeBlock();
      await userEvent.click(screen.getByRole('combobox', { name: /^Code block language:/ }));
      await vi.waitFor(() => {
        const current = screen.getByRole('option', { selected: true });
        expect(document.activeElement).toHaveAttribute('aria-activedescendant', current.id);
      });

      await userEvent.keyboard('{Enter}');

      await vi.waitFor(() => expect(editor.isFocused).toBe(true));
      expect(markdown.serialize(editor.getJSON())).toBe(source);
    },
  );

  test('giving it a title keeps the title by writing the block with fences, and reading it back', async () => {
    const editor = await mountCodeBlock();
    await pointAtCodeBlock();
    await userEvent.click(screen.getByRole('button', { name: 'Code block settings' }));
    const settings = await screen.findByRole('dialog', { name: 'Code block settings' });
    await userEvent.type(within(settings).getByRole('textbox', { name: 'Title' }), 'demo.js');

    await vi.waitFor(() =>
      expect(markdown.serialize(editor.getJSON())).toContain(
        '``` title="demo.js"\nconsole.log(greeting);\n```',
      ),
    );
    const reread = markdown
      .parse(markdown.serialize(editor.getJSON()))
      .content?.find((node) => node.type === 'codeBlock');
    expect(reread?.attrs).toMatchObject({ language: null, meta: 'title="demo.js"' });
  });
});
