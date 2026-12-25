import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { subscribePreviewTabPromotion } from '@/editor/preview-tab-promotion';
import { openProperties } from './property-panel.test-helper';

test('a page counts as edited once a property changes, and not when you only visit its field', async () => {
  const onUserEdit = vi.fn();
  onTestFinished(subscribePreviewTabPromotion(onUserEdit));
  const { provider, properties } = openProperties('---\ntitle: Draft\n---\n');
  const title = page.getByRole('textbox', { name: 'title value', exact: true });

  await title.click();
  await expect.element(title).toHaveFocus();
  await userEvent.tab();
  await expect.element(title).not.toHaveFocus();
  expect(properties()).toEqual({ title: 'Draft' });
  expect(onUserEdit).not.toHaveBeenCalled();

  await title.fill('Published');
  await expect.element(title).toHaveFocus();
  await userEvent.tab();
  await expect.poll(properties).toEqual({ title: 'Published' });
  expect(onUserEdit).toHaveBeenCalledWith(provider.configuration.name);
});
