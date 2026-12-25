import { beforeAll, describe, expect, test } from 'vitest';
import { i18n } from '@/lib/i18n';
import {
  attachmentFolderProblemText,
  attachmentFolderTextFromPath,
  attachmentModeFromPath,
  editedAttachmentFolderPathProblem,
  editedAttachmentPath,
} from './attachment-placement';

beforeAll(() => {
  i18n.activate('en');
});

function typedOver(saved: string, typed: string) {
  const path = editedAttachmentPath(saved, attachmentModeFromPath(saved), typed);
  return { path, problem: editedAttachmentFolderPathProblem(path) };
}

function refusalOf(saved: string, typed: string) {
  const { problem } = typedOver(saved, typed);
  return problem === null ? null : attachmentFolderProblemText(problem);
}

describe('the Folder box of a saved attachment folder', () => {
  test.each([
    ['.//abs', '/abs'],
    ['././/abs', './/abs'],
    ['./ a', ' a'],
    ['./My Notes', 'My Notes'],
    ['assets', 'assets'],
  ])('%j shows as %j, and left as it is it keeps the saved path', (saved, shown) => {
    expect(attachmentFolderTextFromPath(saved)).toBe(shown);
    expect(editedAttachmentPath(saved, attachmentModeFromPath(saved), shown)).toBe(saved);
  });

  test.each([
    ['./assets', 'a /'],
    ['./assets', '/ /'],
    ['./assets', '/ a'],
    ['./assets', '/ ..'],
    ['./assets', './ /a'],
    ['assets', '/ a'],
    ['assets', '/ /'],
  ])('over a saved %j, a typed %j is refused for the space beside its slash', (saved, typed) => {
    expect(refusalOf(saved, typed)).toBe('Remove the spaces at the start or end of the path.');
  });

  test.each([
    ['./assets', 'C:/assets', /^Folder names cannot contain .*< > : /],
    ['assets', '.openknowledge/media', /^Folder path cannot be inside .*\.openknowledge/],
    ['assets', '../escape', /^Path cannot contain "\.\."$/],
  ])('over a saved %j, a typed %j is refused with %s', (saved, typed, refusal) => {
    expect(refusalOf(saved, typed)).toMatch(refusal);
  });

  test.each([
    ['./assets', 'My Notes/Attachments', './My Notes/Attachments'],
    ['./assets', 'assets/ 2024', './assets/ 2024'],
    ['./assets', '/abs', './abs'],
    ['assets', 'My Notes/Attachments', 'My Notes/Attachments'],
    ['assets', 'assets/', 'assets'],
  ])('over a saved %j, a typed %j saves as %j', (saved, typed, path) => {
    expect(typedOver(saved, typed)).toEqual({ path, problem: null });
  });
});
