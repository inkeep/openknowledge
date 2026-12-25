import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  type BrainAccess,
  bindBrowserBrainPrincipal,
  getBrowserBrainAccess,
  setBrowserBrainId,
} from '../lib/brain-capabilities';
import { BRAIN_OPEN, setBrainOpenState } from '../lib/brain-open-store';
import {
  brainPrincipalFor,
  brainPrincipalInReadOnlyWorkspace,
} from '../lib/brain-role-principal.test-helper';
import { canEditDocument } from './document-access';
import {
  type OpenPage,
  openSavedPage,
  openTab,
  recoveredCopies,
  refuse,
  reopened,
  showPage,
  type,
} from './provider-pool-tab.test-helper';
import { deliver, serverAuthenticationFrame } from './server-frames.test-helper';

const { editAccessRequired } = COLLABORATION_REJECTION;
const editor = brainPrincipalFor('editor', 'pat');
const viewer = brainPrincipalFor('viewer', 'pat');
const inReadOnlyWorkspace = brainPrincipalInReadOnlyWorkspace('editor', 'pat');

beforeEach(() => {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  return () => setBrowserBrainId(null);
});

const letIn = (scope: 'read-write' | 'readonly') => (page: OpenPage) =>
  deliver(page.provider, serverAuthenticationFrame(page.provider.effectiveName, scope));
const refuseEdits = (page: OpenPage) => refuse(page, editAccessRequired);
const refuseEditsHere = (page: OpenPage) =>
  refuse(page, `${editAccessRequired}:workspace_read_only`);

function rereads(access: typeof editor) {
  return vi.fn(async (): Promise<BrainAccess> => {
    bindBrowserBrainPrincipal(access);
    return getBrowserBrainAccess();
  });
}

describe('a page open while what this person may do changes', () => {
  test.each([
    ['an editor becomes a viewer', editor, viewer, refuseEdits, 'Typed. '],
    ['an editor becomes a viewer, with nothing typed', editor, viewer, refuseEdits, ''],
    ['the workspace goes read-only', editor, inReadOnlyWorkspace, refuseEditsHere, 'Typed. '],
    ['an editor reconnects as a viewer', editor, viewer, letIn('readonly'), 'Typed. '],
    ['a viewer becomes an editor', viewer, editor, letIn('read-write'), ''],
    ['a viewer changed a drawing that never locks', viewer, viewer, refuseEdits, 'Typed. '],
  ])(
    '%s: it opens again under the new access, and typed words are kept once',
    async (_, before, now, signal, words) => {
      bindBrowserBrainPrincipal(before);
      const refreshEditAccess = rereads(now);
      const tab = openTab({ refreshEditAccess });
      const page = await openSavedPage(tab);
      expect(canEditDocument(page.provider)).toBe(before === editor);
      if (words !== '') type(page, words);

      signal(page);

      const again = await reopened(tab, page);
      expect(refreshEditAccess).toHaveBeenCalledOnce();
      expect(canEditDocument(again.provider)).toBe(now === editor);
      expect(tab.pool.getActive()).toBe(again);
      expect(await recoveredCopies(tab, page)).toEqual(
        words === '' ? [] : [{ markdown: `${words}Saved text.`, reason: 'edit-refused' }],
      );
    },
  );

  test.each([
    ['a viewer connects read-only', viewer, letIn('readonly')],
    ['a viewer with nothing typed is refused edits', viewer, refuseEdits],
    ['an editor connects while the brain is still opening', editor, letIn('read-write')],
  ])('%s: the page stays as it is, with no access check', async (_, person, signal) => {
    bindBrowserBrainPrincipal(person);
    setBrainOpenState(person === editor ? { phase: 'checking', done: 0, total: 10 } : BRAIN_OPEN);
    onTestFinished(() => setBrainOpenState(BRAIN_OPEN));
    const refreshEditAccess = rereads(person);
    const tab = openTab({ refreshEditAccess });
    const page = await openSavedPage(tab);

    signal(page);
    setBrainOpenState(BRAIN_OPEN);

    expect(refreshEditAccess).not.toHaveBeenCalled();
    expect(page.provider.isAttached).toBe(true);
    expect(canEditDocument(page.provider)).toBe(person === editor);
  });

  test('a page closed and opened again during the access check is left as it is', async () => {
    bindBrowserBrainPrincipal(viewer);
    const check = Promise.withResolvers<BrainAccess>();
    const tab = openTab({ refreshEditAccess: () => check.promise });
    const page = await openSavedPage(tab);
    type(page, 'Typed in a drawing. ');
    refuseEdits(page);

    tab.pool.close(page.documentPath);
    const newer = showPage(tab, page.documentPath);
    check.resolve(getBrowserBrainAccess());
    await check.promise;

    expect(tab.pool.canFollowListedChange(page.documentPath)).toBe(true);
    expect(await recoveredCopies(tab, page)).toEqual([]);
    expect(tab.pool.getActive()).toBe(newer);
  });
});
