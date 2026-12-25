import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { translateTextLikeChrome } from '@/test-utils/browser-translation.test-helper';
import { installTranslatedPageTextGuard } from './translated-page-text';

const { removeChild: browserRemoveChild, insertBefore: browserInsertBefore } = Node.prototype;

const usesBrowserMethods = () =>
  Node.prototype.removeChild === browserRemoveChild &&
  Node.prototype.insertBefore === browserInsertBefore;

beforeEach(() => {
  onTestFinished(installTranslatedPageTextGuard());
});

afterEach(() => {
  document.documentElement.classList.remove('translated-ltr', 'translated-rtl', 'dark');
});

function mount() {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  onTestFinished(() => {
    root.unmount();
    container.remove();
  });
  return { container, draw: (content: ReactNode) => flushSync(() => root.render(content)) };
}

async function changePageClass(change: (page: DOMTokenList) => void) {
  change(document.documentElement.classList);
  await Promise.resolve();
}

async function translate(container: Element) {
  translateTextLikeChrome(container);
  await Promise.resolve();
}

function Hint({ icon, text, action }: { icon?: ReactNode; text: ReactNode; action?: ReactNode }) {
  return (
    <p>
      {icon}
      {text}
      {action}
    </p>
  );
}

test.each(['translated-ltr', 'translated-rtl'])(
  'text the app removes leaves a %s page together with its translation',
  async (className) => {
    const { container, draw } = mount();
    draw(<Hint text="No matches" action="Try again" />);
    await changePageClass((page) => page.add(className));
    await translate(container);

    draw(<Hint text={null} action="Try again" />);

    expect(container.textContent).toBe('Try again');
  },
);

test('what the app adds before translated text appears before the translation', async () => {
  const { container, draw } = mount();
  draw(<Hint text="No matches" action="Try again" />);
  await changePageClass((page) => page.add('translated-ltr'));
  await translate(container);

  draw(<Hint icon={<b>Careful</b>} text="No matches" action="Try again" />);

  expect(container.textContent).toBe('CarefulNo matchesTry again');
});

test('text the app changes shows its new words, in a node the translator has not handled yet', async () => {
  const { container, draw } = mount();
  draw(<Hint text={3} action="Try again" />);
  const handled = container.querySelector('p')?.firstChild;
  await changePageClass((page) => page.add('translated-ltr'));

  for (const count of [7, 8]) {
    await translate(container);
    draw(<Hint text={count} action="Try again" />);
    await Promise.resolve();

    expect(container.textContent).toBe(`${count}Try again`);
    expect(container.querySelector('p > font')).toBeNull();
    expect(container.contains(handled ?? null)).toBe(false);
  }
});

test('a sentence comes back whole when its translation spread the words over other texts', async () => {
  const { container, draw } = mount();
  const sentence = (count: number) => (
    <p>
      Edited <b>{count} minutes</b> ago
    </p>
  );
  draw(sentence(3));
  await changePageClass((page) => page.add('translated-ltr'));
  await translate(container);
  const [first, ...others] = container.querySelectorAll('p > font, b > font');
  first?.replaceChildren('Vor 3 Minuten bearbeitet');
  for (const other of others) other.replaceChildren();

  draw(sentence(7));
  await Promise.resolve();

  expect(container.textContent).toBe('Edited 7 minutes ago');
});

test('a neighbour that changed while the sentence waited for its new translation keeps its new words', async () => {
  const { container, draw } = mount();
  const sentence = (count: number, folder: string) => (
    <p>
      {count} files in <b>{folder}</b>
    </p>
  );
  draw(sentence(3, 'Recipes'));
  await changePageClass((page) => page.add('translated-ltr'));
  await translate(container);
  draw(sentence(4, 'Recipes'));
  await Promise.resolve();

  draw(sentence(5, 'Trips'));
  await Promise.resolve();
  await Promise.resolve();
  expect(container.textContent).toBe('5 files in Trips');

  await changePageClass((page) => page.remove('translated-ltr'));
  expect(container.textContent).toBe('5 files in Trips');
});

test('the app keeps changing its text after the reader asks for the original page', async () => {
  const { container, draw } = mount();
  draw(<Hint text={3} action="Try again" />);
  await changePageClass((page) => page.add('translated-ltr'));
  await translate(container);
  draw(<Hint text={7} action="Try again" />);
  await Promise.resolve();

  await changePageClass((page) => page.remove('translated-ltr'));
  draw(<Hint text={8} action="Try again" />);
  expect(container.textContent).toBe('8Try again');

  draw(<Hint text={null} action="Try again" />);
  expect(container.textContent).toBe('Try again');
});

test('the app can remove changed text while the reader switches to another language', async () => {
  const { container, draw } = mount();
  draw(<Hint text={3} action="Try again" />);
  await changePageClass((page) => page.add('translated-ltr'));
  await translate(container);
  draw(<Hint text={7} action="Try again" />);
  await Promise.resolve();
  const untranslated = container.querySelector('p')?.firstChild;
  await translate(container);
  container.querySelector('p > font')?.replaceWith(untranslated ?? '');
  await Promise.resolve();

  draw(<Hint text={null} action="Try again" />);

  expect(container.textContent).toBe('Try again');
});

test('removing a node from the wrong parent still fails on a translated page', async () => {
  await changePageClass((page) => page.add('translated-ltr'));
  expect(usesBrowserMethods()).toBe(false);

  expect(() => document.body.removeChild(document.createTextNode('elsewhere'))).toThrow(
    expect.objectContaining({ name: 'NotFoundError' }),
  );
});

test('removing an element twice still fails and leaves the translation beside it', async () => {
  const { container } = mount();
  container.append('No matches');
  const action = container.appendChild(document.createElement('b'));
  await changePageClass((page) => page.add('translated-ltr'));
  await translate(container);
  action.remove();
  await Promise.resolve();

  expect(() => container.removeChild(action)).toThrow(
    expect.objectContaining({ name: 'NotFoundError' }),
  );
  expect(container.textContent).toBe('No matches');
});

test('a page that is not translated keeps the browser’s own methods', async () => {
  expect(usesBrowserMethods()).toBe(true);

  await changePageClass((page) => page.add('dark'));
  expect(usesBrowserMethods()).toBe(true);

  await changePageClass((page) => page.add('translated-ltr'));
  expect(usesBrowserMethods()).toBe(false);

  await changePageClass((page) => page.remove('translated-ltr'));
  expect(usesBrowserMethods()).toBe(true);

  await changePageClass((page) => page.add('translated-ltr'));
  expect(usesBrowserMethods()).toBe(false);
});
