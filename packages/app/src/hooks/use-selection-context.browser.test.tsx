import { render } from '@testing-library/react';
import { useRef, useState } from 'react';
import { assert, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { getSelectionContext } from '@/editor/selection-context';
import { usePublishFrontmatterSelection, useSelectionContext } from './use-selection-context';

const DOC = 'notes';

function Harness() {
  const ref = useRef<HTMLDivElement>(null);
  usePublishFrontmatterSelection(ref, DOC);
  return (
    <div ref={ref}>
      <textarea aria-label="Property value" defaultValue="a long description value" />
      <span>static value text</span>
    </div>
  );
}

function RedrawnField() {
  const ref = useRef<HTMLDivElement>(null);
  const [value, setValue] = useState('Kim');
  usePublishFrontmatterSelection(ref, DOC);
  useSelectionContext(DOC, 'frontmatter');
  return (
    <div ref={ref}>
      <textarea
        aria-label="Property value"
        value={value}
        onChange={(event) => setValue(event.currentTarget.value)}
      />
    </div>
  );
}

function mountTextarea(field = <Harness />) {
  const { getByRole, unmount } = render(field);
  const textarea = getByRole('textbox', { name: 'Property value' });
  assert(textarea instanceof HTMLTextAreaElement);
  textarea.focus();
  expect(document.activeElement).toBe(textarea);
  return { textarea, unmount };
}

function frontmatterSelection() {
  return getSelectionContext(DOC, 'frontmatter');
}

describe('usePublishFrontmatterSelection', () => {
  test('a highlight inside a property textarea publishes a frontmatter snapshot', async () => {
    const { textarea } = mountTextarea();
    textarea.setSelectionRange(2, 18);

    await expect.poll(frontmatterSelection).toMatchObject({
      surface: 'frontmatter',
      markdown: 'long description',
    });
  });

  test('a collapsed selection clears the frontmatter entry', async () => {
    const { textarea } = mountTextarea();
    textarea.setSelectionRange(2, 18);
    await expect.poll(frontmatterSelection).not.toBeNull();

    textarea.setSelectionRange(5, 5);

    await expect.poll(frontmatterSelection).toBeNull();
  });

  test('a DOM Range over a static value display also publishes', async ({ onTestFinished }) => {
    const { getByText } = render(<Harness />);
    const range = document.createRange();
    range.selectNodeContents(getByText('static value text'));
    const selection = document.getSelection();
    assert(selection);
    onTestFinished(() => selection.removeAllRanges());
    selection.removeAllRanges();
    selection.addRange(range);

    await expect.poll(frontmatterSelection).toMatchObject({
      surface: 'frontmatter',
      markdown: 'static value text',
    });
  });

  test('unmount clears the doc frontmatter entry', async () => {
    const { textarea, unmount } = mountTextarea();
    textarea.setSelectionRange(0, 6);
    await expect.poll(frontmatterSelection).not.toBeNull();

    unmount();

    expect(frontmatterSelection()).toBeNull();
  });

  test('a field drawn anew in the moment its passage is typed over keeps the new value', async () => {
    const { textarea } = mountTextarea(<RedrawnField />);
    textarea.setSelectionRange(0, 'Kim'.length);
    await expect.poll(frontmatterSelection).toMatchObject({ markdown: 'Kim' });

    await userEvent.keyboard('Ada');

    expect(textarea.value).toBe('Ada');
    expect(frontmatterSelection()).toBeNull();
  });
});
