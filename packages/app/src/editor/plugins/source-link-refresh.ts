import { ViewPlugin } from '@codemirror/view';
import { subscribeToLinkValidationPolicy } from '../link-validation-policy';
import { getPageListCache, subscribePageListCache } from '../page-list-cache';

export const sourceLinkRefresh = ViewPlugin.define((view) => {
  let current = getPageListCache();
  let pending = false;
  const unsubscribeList = subscribePageListCache((snapshot) => {
    if (current === snapshot) return;
    current = snapshot;
    if (pending) return;
    pending = true;
    queueMicrotask(() => {
      if (!pending) return;
      pending = false;
      view.dispatch({});
    });
  });
  const unsubscribePolicy = subscribeToLinkValidationPolicy(() => view.dispatch({}));
  return {
    destroy() {
      pending = false;
      unsubscribeList();
      unsubscribePolicy();
    },
  };
});
