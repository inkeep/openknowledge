import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { requestSkillsDockExpanded } from './skills-dock-expanded-store';

beforeEach(__resetPaneVisibilityStoreForTests);
afterEach(__resetPaneVisibilityStoreForTests);

test('asking for the dock also asks a hidden editor to show, since the dock lives in it', () => {
  const requests: PaneVisibilityRequest[] = [];
  paneVisibilityStore.subscribeRequests((request) => requests.push(request));

  requestSkillsDockExpanded();

  expect(requests).toEqual([{ pane: 'editor', open: true }]);
});
