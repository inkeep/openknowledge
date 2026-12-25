import { cleanup, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  ComposerMentionInput,
  type ComposerMentionInputHandle,
} from '@/editor/ComposerMentionInput';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  ComposerAddMenu,
  ComposerCommandsMenuItem,
  ComposerFilesMenuItem,
  ComposerMentionMenuItem,
} from './ComposerAddMenu';

vi.mock(import('@/lib/brain-listing'), () => ({
  listBrainEntries: async () => ({ entries: [] }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ComposerAddMenu', () => {
  test('pressing Escape returns keyboard focus to the add menu trigger', async () => {
    renderWithI18n(
      <ComposerAddMenu composerRef={createRef()} testId="composer-add">
        <ComposerMentionMenuItem onSelect={() => {}} />
      </ComposerAddMenu>,
    );

    const trigger = screen.getByRole('button', { name: 'Add to prompt' });
    await userEvent.click(trigger);
    await screen.findByRole('menuitem', { name: 'Mention a page' });
    await userEvent.keyboard('{Escape}');

    await waitFor(() => {
      expect(document.querySelector('[data-composer-portal]')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
  });

  test('the ACP variant can add a commands entry without changing the shared trigger', async () => {
    const composerRef = createRef<ComposerMentionInputHandle>();

    renderWithI18n(
      <>
        <ComposerMentionInput
          ref={composerRef}
          ariaLabel="Prompt"
          attachmentDrop={{ kind: 'host' }}
          onEmptyChange={() => {}}
          onSubmit={() => {}}
          slashCommands={[{ name: 'review', description: 'Review the current diff' }]}
        />
        <ComposerAddMenu composerRef={createRef()} testId="composer-add">
          <ComposerFilesMenuItem onFiles={() => {}} attachmentMode="reference" />
          <ComposerCommandsMenuItem
            onSelect={() => composerRef.current?.openSlashCommandPicker()}
          />
        </ComposerAddMenu>
      </>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));
    expect(
      (
        await screen.findByRole('menuitem', {
          name: 'Attach files · brain files as references',
        })
      ).textContent,
    ).toBe('Attach files · brain files as references');
    await userEvent.click(screen.getByRole('menuitem', { name: 'Commands' }));

    await waitFor(() => {
      expect(document.querySelector('[data-composer-portal]')).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Prompt' }));
    });
  });

  test('choosing Attach files takes several files and puts focus back in the composer, not on the Add to prompt button', async () => {
    const composerRef = createRef<ComposerMentionInputHandle>();
    const notesFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const imageFile = new File(['image'], 'diagram.png', { type: 'image/png' });
    const onFiles = vi.fn((_files: readonly File[]) => {});
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (
      this: HTMLInputElement,
    ) {
      expect(this.multiple).toBe(true);
      Object.defineProperty(this, 'files', {
        configurable: true,
        value: [notesFile, imageFile],
      });
      this.dispatchEvent(new Event('change'));
    });

    renderWithI18n(
      <>
        <ComposerMentionInput
          ref={composerRef}
          ariaLabel="Prompt"
          attachmentDrop={{ kind: 'host' }}
          onEmptyChange={() => {}}
          onSubmit={() => {}}
        />
        <ComposerAddMenu composerRef={composerRef} testId="composer-add">
          <ComposerFilesMenuItem onFiles={onFiles} />
        </ComposerAddMenu>
      </>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Attach files' }));

    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Prompt' }));
    });
    expect(onFiles).toHaveBeenCalledExactlyOnceWith([notesFile, imageFile]);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  test('choosing Mention a page puts an @ in the composer and leaves keyboard focus there', async () => {
    const composerRef = createRef<ComposerMentionInputHandle>();

    renderWithI18n(
      <>
        <ComposerMentionInput
          ref={composerRef}
          ariaLabel="Prompt"
          attachmentDrop={{ kind: 'host' }}
          onEmptyChange={() => {}}
          onSubmit={() => {}}
        />
        <ComposerAddMenu composerRef={createRef()} testId="composer-add">
          <ComposerMentionMenuItem onSelect={() => composerRef.current?.openMentionPicker()} />
        </ComposerAddMenu>
      </>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));
    const mention = await screen.findByRole('menuitem', { name: 'Mention a page' });
    expect(screen.queryByRole('menuitem', { name: 'Commands' })).toBeNull();
    await userEvent.click(mention);

    await waitFor(() => {
      expect(document.querySelector('[data-composer-portal]')).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Prompt' }));
    });
    await userEvent.keyboard('r');
    expect(screen.getByRole('textbox', { name: 'Prompt' }).textContent).toBe('@r');
  });
});
