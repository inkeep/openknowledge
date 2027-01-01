import { act, cleanup, fireEvent } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { CommandDialog, CommandInput, CommandList } from '@/components/ui/command';
import { dynamicActivate } from '@/lib/activate-locale';
import { pasteShopPrice } from '@/lib/paste-raised-figures.test-helper';
import { emulateComputerLocale } from '../../tests/foundation/computer-locale.test-helper';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  applyTheme,
  DEFAULT_THEME_CASES,
  withAppStylesheet,
} from '../../tests/foundation/theme-cases.test-helper';
import {
  settleAnimations,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';
import {
  DateWidget,
  ListWidget,
  NumberWidget,
  TextWidget,
  TypeIconButton,
} from './PropertyWidgets';

function WithOtherButton({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <Button type="button">Elsewhere</Button>
    </>
  );
}

function hidePage() {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  visibility.mockRestore();
}

const leaveField = () => userEvent.click(page.getByRole('button', { name: 'Elsewhere' }));

function lookAtAnotherWindow() {
  const field = document.activeElement ?? document.body;
  fireEvent.blur(field);
  expect(field).toHaveFocus();
  fireEvent.focus(field);
}

async function openSearchWindow() {
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(page.getByRole('combobox', { name: 'Search' })).toHaveFocus();
}

async function lookIntoTheSearchWindow() {
  const field = document.activeElement;
  await openSearchWindow();
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => document.activeElement).toBe(field);
}

function WithSearchWindow({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div
        role="presentation"
        onKeyDown={(event) => {
          if (event.ctrlKey && event.key === 'k') setOpen(true);
        }}
      >
        {children}
      </div>
      <CommandDialog
        open={open}
        onOpenChange={setOpen}
        title="Search"
        description="Search files"
        label="Search"
        query=""
        onQueryChange={() => {}}
        resetHighlightKey=""
      >
        <CommandInput />
        <CommandList />
      </CommandDialog>
    </>
  );
}

function lookAtAnotherTab() {
  hidePage();
  lookAtAnotherWindow();
}

afterEach(() => {
  cleanup();
});

function renderList(keyName: string, value: string[] = []) {
  const commits: string[][] = [];
  renderWithI18n(
    <WithOtherButton>
      <TooltipProvider>
        <ListWidget keyName={keyName} value={value} onCommit={(next) => commits.push(next)} />
      </TooltipProvider>
    </WithOtherButton>,
  );
  return { input: page.getByRole('textbox', { name: `${keyName} value` }), commits };
}

test('the type of an inherited property is reached from the keyboard and says why it is fixed', async () => {
  renderWithI18n(
    <TooltipProvider>
      <TypeIconButton keyName="status" type="text" onChangeType={() => {}} disabled />
    </TooltipProvider>,
  );

  await userEvent.keyboard('{Tab}');

  await expect.element(page.getByRole('button', { name: /^status type: Text/ })).toHaveFocus();
  await expect.element(page.getByText('Inherited — set a value here to replace it.')).toBeVisible();
  await userEvent.keyboard('{Enter}');
  expect(page.getByRole('menu').query()).toBeNull();
});

describe('a tag', () => {
  withAppStylesheet();

  test.each(DEFAULT_THEME_CASES)(
    'reads at 4.5:1 in the $kind theme, at rest and under the pointer',
    async (theme) => {
      applyTheme(theme);
      renderList('tags', ['showcase']);
      const tag = page.getByRole('button', { name: 'Open documents tagged #showcase' });
      const ratio = async () => {
        await settleAnimations();
        return textMeasurement(tag.element()).ratio;
      };

      onTestFinished(() => userEvent.unhover(document.body));
      expect(await ratio()).toBeGreaterThanOrEqual(4.5);
      await userEvent.hover(tag);
      expect(await ratio()).toBeGreaterThanOrEqual(4.5);
    },
  );
});

describe('ListWidget chips', () => {
  test('only malformed tags are marked invalid', () => {
    renderList('tags', ['showcase', '2026', 'has spaces', 'proj/team', 'hello!']);
    const chips = page.getByTestId('list-chip').elements();
    expect(chips).toHaveLength(5);
    expect(
      chips.filter((chip) => chip.dataset.tagInvalid === 'true').map((chip) => chip.textContent),
    ).toEqual(['has spaces', 'hello!']);
  });

  test('aliases are never marked as invalid tags', () => {
    renderList('aliases', ['has spaces', '2026', 'hello!']);
    const chips = page.getByTestId('list-chip').elements();
    expect(chips).toHaveLength(3);
    for (const chip of chips) expect(chip).not.toHaveAttribute('data-tag-invalid');
  });

  test('hovering a valid tag shows no grammar warning', async () => {
    const { input } = renderList('tags', ['showcase', 'bad!']);
    const tooltip = page.getByRole('tooltip');
    await input.hover();
    await expect.element(tooltip).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Open documents tagged #showcase' }).hover();
    expect(tooltip.query()).toBeNull();
    await page.getByText('bad!', { exact: true }).hover();
    await expect.element(tooltip).toMatchTextContent('Tags must start with a letter or digit');
  });

  test('the Remove button of a value takes out that value alone', async () => {
    const { commits } = renderList('aliases', ['first', 'second', 'third']);
    await userEvent.click(page.getByRole('button', { name: 'Remove second' }));
    expect(commits).toEqual([['first', 'third']]);
  });
});

describe('ListWidget drafts', () => {
  test('Enter keeps an invalid tag for correction and explains the error until the next keystroke', async () => {
    const { input, commits } = renderList('tags');
    await userEvent.type(input, 'bad!{Enter}');
    await expect
      .element(page.getByRole('alert'))
      .toMatchTextContent('Tags must start with a letter or digit');
    expect(input.element()).toHaveAccessibleDescription(/Tags must start with a letter or digit/);
    expect(input.element()).toHaveAttribute('aria-invalid', 'true');
    expect(input.element()).toHaveAttribute('data-tag-invalid', 'true');
    expect(input.element()).toHaveValue('bad!');
    expect(commits).toEqual([]);

    await userEvent.keyboard('x');
    expect(input.element()).toHaveValue('bad!x');
    expect(input.element()).not.toHaveAttribute('aria-invalid');
    expect(page.getByRole('alert').query()).toBeNull();
  });

  test.each([
    ['tags', 'showcase', 'showcase'],
    ['tags', '2026', '2026'],
    ['tags', '#showcase', 'showcase'],
    ['aliases', '#literal', '#literal'],
    ['aliases', '2026', '2026'],
    ['aliases', 'has spaces!', 'has spaces!'],
  ])('Enter in %s saves "%s" as "%s" and clears the draft', async (keyName, draft, saved) => {
    const { input, commits } = renderList(keyName);
    await userEvent.type(input, draft);
    await expect.element(input).toHaveValue(draft);
    await userEvent.keyboard('{Enter}');
    await expect.element(input).toHaveValue('');
    expect(commits).toEqual([[saved]]);
    expect(input.element()).not.toHaveAttribute('aria-invalid');
    expect(page.getByRole('alert').query()).toBeNull();
  });

  test('Escape clears a rejected tag and its grammar error without committing', async () => {
    const { input, commits } = renderList('tags');
    const alert = page.getByRole('alert');
    await userEvent.type(input, 'bad!{Enter}');
    await expect.element(alert).toMatchTextContent('Tags must start with a letter or digit');
    await expect.element(input).toHaveAttribute('aria-invalid', 'true');
    await expect.element(input).toHaveValue('bad!');
    await expect.element(input).toHaveFocus();

    await userEvent.keyboard('{Escape}');

    await expect.element(input).toHaveValue('');
    expect(input.element()).not.toHaveFocus();
    expect.soft(input.element()).not.toHaveAttribute('aria-invalid');
    expect(alert.query()).toBeNull();
    expect(input.element()).not.toHaveAttribute('aria-describedby');
    expect(commits).toEqual([]);
  });

  test.each(['tags', 'aliases'])(
    'Escape cancels the draft in %s and the next blur saves only the new chip',
    async (keyName) => {
      const { input, commits } = renderList(keyName);
      await userEvent.type(input, 'foo');
      await expect.element(input).toHaveValue('foo');
      await expect.element(input).toHaveFocus();

      await userEvent.keyboard('{Escape}');

      await expect.element(input).toHaveValue('');
      expect(input.element()).not.toHaveFocus();
      expect(commits).toEqual([]);

      await userEvent.type(input, 'bar');
      await expect.element(input).toHaveFocus();
      expect(commits).toEqual([]);
      await leaveField();
      await expect.element(input).toHaveValue('');
      expect(commits).toEqual([['bar']]);
    },
  );

  test('Escape preserves the validation error from the new property row', async () => {
    const commits: string[][] = [];
    renderWithI18n(
      <>
        <ListWidget
          keyName="__add__"
          value={[]}
          onCommit={(next) => commits.push(next)}
          invalid
          describedBy="value-error"
        />
        <span id="value-error">Value is required</span>
      </>,
    );
    const input = page.getByRole('textbox', { name: '__add__ value' });
    await userEvent.type(input, 'foo');
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue('foo');
    await expect.element(input).toHaveAttribute('aria-invalid', 'true');
    await userEvent.keyboard('{Escape}');
    await expect.element(input).toHaveValue('');
    expect(input.element()).not.toHaveFocus();
    expect(input.element()).toHaveAttribute('aria-invalid', 'true');
    expect(input.element()).toHaveAccessibleDescription('Value is required');
    expect(commits).toEqual([]);
  });

  test.each([
    { key: 'Enter', reportedBy: 'isComposing', event: { isComposing: true } },
    { key: 'Enter', reportedBy: 'keyCode 229', event: { keyCode: 229 } },
    { key: 'Escape', reportedBy: 'isComposing', event: { isComposing: true } },
  ])(
    '$key that belongs to an input method ($reportedBy) keeps the draft for the next Enter to save',
    async ({ key, event }) => {
      const { input, commits } = renderList('aliases');
      await userEvent.fill(input, 'メモ');
      fireEvent.keyDown(input.element(), { key, ...event });

      expect(commits).toEqual([]);
      await expect.element(input).toHaveFocus();
      await expect.element(input).toHaveValue('メモ');
      await userEvent.keyboard('{Enter}');
      await expect.element(input).toHaveValue('');
      expect(commits).toEqual([['メモ']]);
    },
  );

  test('leaving a valid draft appends the chip once', async () => {
    const { input, commits } = renderList('tags', ['first']);
    await userEvent.type(input, 'second');
    await expect.element(input).toHaveFocus();
    expect(commits).toEqual([]);
    await leaveField();
    await expect.element(input).toHaveValue('');
    expect(commits).toEqual([['first', 'second']]);
  });
});

describe('a page that is closed with an entry of a list still being typed', () => {
  test('gets that entry once', async () => {
    const commits: string[][] = [];
    renderWithI18n(
      <ListWidget keyName="people" value={['Ann']} onCommit={(next) => commits.push(next)} />,
    );
    await userEvent.fill(page.getByRole('textbox', { name: 'people value' }), 'Bo');

    window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    window.dispatchEvent(new PageTransitionEvent('pagehide'));

    expect(commits).toEqual([['Ann', 'Bo']]);
    await expect.element(page.getByRole('textbox', { name: 'people value' })).toHaveValue('');
  });
});

describe('a property field that you come back to', () => {
  const elsewhere = [
    ['window', lookAtAnotherWindow],
    ['tab', lookAtAnotherTab],
  ] as const;

  function renderPrice() {
    const commits: number[] = [];
    let arrives: (value: number) => void = () => {};
    function Price() {
      const [value, setValue] = useState(85);
      arrives = setValue;
      return (
        <NumberWidget
          keyName="price"
          value={value}
          onCommit={(next) => {
            commits.push(next);
            setValue(next);
          }}
        />
      );
    }
    renderWithI18n(
      <WithOtherButton>
        <WithSearchWindow>
          <Price />
        </WithSearchWindow>
      </WithOtherButton>,
    );
    return {
      input: page.getByRole('spinbutton', { name: 'price value' }),
      commits,
      arrives: (value: number) => act(() => arrives(value)),
    };
  }

  test.each(elsewhere)(
    'a number is saved and goes on behind its point after a look at another %s',
    async (_kind, look) => {
      await emulateComputerLocale('en-US');
      const { input, commits } = renderPrice();
      await userEvent.fill(input, '12.');
      look();
      expect(commits).toEqual([12]);

      await userEvent.keyboard('50{Enter}');

      expect(commits).toEqual([12, 12.5]);
      await expect.element(input).toHaveValue('12.5');
    },
  );

  test.each([
    { left: '12.', saved: 12.5 },
    { left: '', saved: 50 },
  ])(
    '"$left" stays through two looks with a slip taken back between them',
    async ({ left, saved }) => {
      const { input, commits } = renderPrice();
      await userEvent.fill(input, left);
      lookAtAnotherWindow();
      await userEvent.keyboard('4{Backspace}');
      lookAtAnotherWindow();

      await userEvent.keyboard('50{Enter}');

      expect(commits.at(-1)).toBe(saved);
    },
  );

  test.each([
    { locale: 'en-US', keys: '489.', first: 489, rest: '65', second: 489.65 },
    { locale: 'de-DE', keys: '489,50', first: 489.5, rest: '6', second: 489.506 },
    { locale: 'en-US', keys: '62.{ArrowLeft}', first: 62, rest: '75', second: 6275 },
    { locale: 'en-US', keys: '1,25', first: 1.25, rest: '4', second: 1.254 },
  ])(
    'after $keys, two looks into the search and one at another window a price goes on with $rest where the cursor stood',
    async ({ locale, keys, first, rest, second }) => {
      await emulateComputerLocale(locale);
      const { input, commits } = renderPrice();
      await userEvent.clear(input);
      await userEvent.keyboard(keys);
      await openSearchWindow();
      expect(commits).toEqual([first]);
      await userEvent.keyboard('{Escape}');
      await expect.element(input).toHaveFocus();
      await lookIntoTheSearchWindow();
      lookAtAnotherWindow();

      await userEvent.keyboard(`${rest}{Enter}`);

      expect(commits).toEqual([first, second]);
      await expect
        .element(input)
        .toHaveValue(second.toLocaleString(locale, { useGrouping: false }));
    },
  );

  test.each(['489.', '24'])(
    "someone else's number shows after %s and a look into the search window",
    async (typed) => {
      const { input, commits, arrives } = renderPrice();
      await userEvent.fill(input, typed);
      await lookIntoTheSearchWindow();
      arrives(500);
      await expect.element(input).toHaveValue('500');

      await leaveField();

      await expect.element(input).toHaveValue('500');
      expect(commits).toEqual([Number(typed)]);
    },
  );

  test('a finished number shows as it is saved after a look into the search window', async () => {
    await emulateComputerLocale('en-US');
    const { input, commits } = renderPrice();
    await userEvent.fill(input, '1,234');
    await lookIntoTheSearchWindow();
    await expect.element(input).toHaveValue('1234');

    await userEvent.keyboard('{Backspace}{Enter}');

    expect(commits).toEqual([1234, 123]);
  });

  test('an unfinished number that you left shows as it is saved when you click into it again', async () => {
    const { input } = renderPrice();
    await userEvent.fill(input, '489.');
    await lookIntoTheSearchWindow();
    await leaveField();
    await expect.element(input).toHaveValue('489');

    await input.click();

    await expect.element(input).toHaveFocus();
    expect(input.element()).toHaveValue('489');
  });

  test('what you add between two looks is saved at the second one', async () => {
    const { input, commits } = renderPrice();
    await userEvent.fill(input, '12.');
    lookAtAnotherWindow();
    await userEvent.keyboard('5');

    lookAtAnotherWindow();

    expect(commits).toEqual([12, 12.5]);
  });

  test.each(elsewhere)(
    'a number that you emptied is still empty after a look at another %s',
    async (_kind, look) => {
      const { input, commits } = renderPrice();
      await userEvent.clear(input);
      look();

      await userEvent.keyboard('50{Enter}');

      expect(commits).toEqual([50]);
    },
  );

  test.each(elsewhere)(
    'a date that you emptied is still empty after a look at another %s',
    async (_kind, look) => {
      const commits: string[] = [];
      renderWithI18n(
        <DateWidget keyName="due" value="2026-01-05" onCommit={(next) => commits.push(next)} />,
      );
      await userEvent.clear(page.getByRole('textbox', { name: 'due value' }));
      look();

      await userEvent.keyboard('2026-02-07{Enter}');

      expect(commits).toEqual(['2026-02-07']);
    },
  );

  test('a year goes on after its first two digits', async () => {
    const commits: string[] = [];
    const field = (value: string) => (
      <DateWidget keyName="due" value={value} onCommit={(next) => commits.push(next)} />
    );
    const view = renderWithI18n(field('2026-12-29'));
    const input = page.getByRole('textbox', { name: 'due value' });
    await userEvent.fill(input, '1/5/20');
    lookAtAnotherWindow();
    expect(commits).toEqual(['2020-01-05']);
    view.rerender(field('2020-01-05'));

    await userEvent.keyboard('27{Enter}');

    expect(commits).toEqual(['2020-01-05', '2027-01-05']);
  });

  test('a web address is saved and stays open for the rest of it', async () => {
    const commits: string[] = [];
    const field = (value: string) => (
      <TextWidget keyName="site" value={value} onCommit={(next) => commits.push(next)} />
    );
    const view = renderWithI18n(field('https://example.com/a'));
    await page.getByRole('button', { name: 'Edit site' }).click();
    lookAtAnotherWindow();
    await userEvent.keyboard('b');
    lookAtAnotherWindow();
    expect(commits).toEqual(['https://example.com/ab']);
    view.rerender(field('https://example.com/ab'));

    await userEvent.keyboard('c');

    await expect
      .element(page.getByRole('textbox', { name: 'site value' }))
      .toHaveValue('https://example.com/abc');
  });

  test("a number put back as it was shows someone else's newer one", async () => {
    const commits: number[] = [];
    const field = (value: number) => (
      <NumberWidget keyName="price" value={value} onCommit={(next) => commits.push(next)} />
    );
    const view = renderWithI18n(field(1));
    const input = page.getByRole('spinbutton', { name: 'price value' });
    await userEvent.fill(input, '2');
    view.rerender(field(3));
    await userEvent.fill(input, '1');

    lookAtAnotherWindow();

    await expect.element(input).toHaveValue('3');
    expect(commits).toEqual([]);
  });

  describe("someone else's numbers while you type one digit more and take it back", () => {
    async function typeOnBeside(values: number[]) {
      const commits: number[] = [];
      const field = (value: number) => (
        <NumberWidget keyName="price" value={value} onCommit={(next) => commits.push(next)} />
      );
      const view = renderWithI18n(field(85));
      const input = page.getByRole('spinbutton', { name: 'price value' });
      await userEvent.fill(input, '12.');
      lookAtAnotherWindow();
      view.rerender(field(12));
      await userEvent.keyboard('4');
      for (const value of values) view.rerender(field(value));
      await userEvent.keyboard('{Backspace}');
      return { input, commits, arrives: (value: number) => view.rerender(field(value)) };
    }

    test.each([
      { theirs: 'the newest', beside: [15], later: [], shown: '15' },
      { theirs: 'one that comes after the digit is gone', beside: [15], later: [17], shown: '17' },
      { theirs: 'the one from before you, put back,', beside: [85], later: [], shown: '85' },
    ])('$theirs shows once you leave', async ({ beside, later, shown }) => {
      const { input, commits, arrives } = await typeOnBeside(beside);
      for (const value of later) arrives(value);
      lookAtAnotherWindow();
      expect(input.element()).toHaveValue('12.');

      await userEvent.tab();

      await expect.element(input).toHaveValue(shown);
      expect(commits).toEqual([12]);
    });

    test('yours stays open behind its point when they put it back', async () => {
      const { commits } = await typeOnBeside([15, 12]);
      lookAtAnotherWindow();

      await userEvent.keyboard('50{Enter}');

      expect(commits).toEqual([12, 12.5]);
    });
  });
});

describe('TextWidget links', () => {
  function renderValues(values: readonly string[]) {
    renderWithI18n(
      <WithOtherButton>
        {values.map((value) => (
          <TextWidget key={value} keyName="site" value={value} onCommit={() => {}} />
        ))}
      </WithOtherButton>,
    );
  }

  function renderText(value: string) {
    const commits: string[] = [];
    renderWithI18n(
      <WithOtherButton>
        <TextWidget keyName="site" value={value} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>,
    );
    return {
      commits,
      link: page.getByRole('link', { name: 'Open site in browser' }),
      edit: page.getByRole('button', { name: 'Edit site' }),
      input: page.getByRole('textbox', { name: 'site value' }),
    };
  }

  test('a web address shows as a named link that opens in a new tab', () => {
    const urls = ['https://example.com/issues/123', 'HTTPS://example.com', 'http://example.com'];
    renderValues(urls);
    const links = page.getByRole('link', { name: 'Open site in browser' }).elements();
    expect(links.map((link) => link.getAttribute('href'))).toEqual(urls);
    for (const link of links) {
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(page.getByRole('textbox').query()).toBeNull();
  });

  test('any other value stays editable text without a link', () => {
    const values = [
      '',
      '   ',
      '/abs/path',
      './sib',
      '#section',
      '?q=1',
      'mailto:user@example.com',
      'tel:+15551234567',
      'ftp://files.example.com',
      'just some notes',
    ];
    renderValues(values);
    expect(
      page
        .getByRole('textbox')
        .elements()
        .map((field) => (field as HTMLTextAreaElement).value),
    ).toEqual(values);
    expect(page.getByRole('link').query()).toBeNull();
  });

  test('leaving an unchanged URL restores the link without saving', async () => {
    const { link, edit, input, commits } = renderText('https://example.com');
    await edit.click();
    await expect.element(input).toHaveFocus();
    expect(input.element()).toHaveValue('https://example.com');
    expect(link.query()).toBeNull();
    await leaveField();
    await expect.element(link).toBeVisible();
    expect(input.query()).toBeNull();
    expect(commits).toEqual([]);
  });

  test('leaving an edited URL saves the new value and returns to link view', async () => {
    const { link, edit, input, commits } = renderText('https://example.com');
    await edit.click();
    await expect.element(input).toHaveFocus();
    await input.fill('https://updated.com');
    await leaveField();
    await expect.element(link).toBeVisible();
    expect(commits).toEqual(['https://updated.com']);
  });
});

describe('a property field that you leave without a change', () => {
  test('a number field shows the number that arrived while it had the focus, and saves nothing', async () => {
    const commits: number[] = [];
    const field = (value: number) => (
      <WithOtherButton>
        <NumberWidget keyName="count" value={value} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>
    );
    const view = renderWithI18n(field(1));
    const input = page.getByRole('spinbutton', { name: 'count value' });
    await userEvent.click(input);
    view.rerender(field(2));
    await leaveField();

    await expect.element(input).toHaveValue('2');
    expect(commits).toEqual([]);
  });

  test('a date field shows the date that arrived while it had the focus, and saves nothing', async () => {
    const commits: string[] = [];
    const field = (value: string) => (
      <WithOtherButton>
        <DateWidget keyName="due" value={value} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>
    );
    const view = renderWithI18n(field('2026-01-05'));
    const input = page.getByRole('textbox', { name: 'due value' });
    await userEvent.click(input);
    view.rerender(field('2026-02-07'));
    await leaveField();

    await expect.element(input).toHaveValue('Feb 7, 2026');
    expect(commits).toEqual([]);
  });
});

describe('a property field that you change', () => {
  test('a decimal comma and a printed minus survive a number edit', async () => {
    const commits: number[] = [];
    renderWithI18n(
      <WithOtherButton>
        <NumberWidget keyName="balance" value={7} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>,
    );
    const input = page.getByRole('spinbutton', { name: 'balance value' });
    await input.click();
    await userEvent.clear(input);
    await userEvent.keyboard('18,25');
    await leaveField();
    expect(commits).toEqual([18.25]);

    await input.fill('−9.5');
    await userEvent.keyboard('{ArrowUp}');
    expect(input.element()).toHaveAttribute('aria-valuenow', '-8.5');
    await userEvent.keyboard('{ArrowDown}{Enter}');
    expect(commits).toEqual([18.25, -9.5]);
  });

  test('a computer with a decimal comma shows a saved number the way it reads one', async () => {
    await emulateComputerLocale('de-DE');
    expect((1.5).toLocaleString()).toBe('1,5');
    const commits: number[] = [];
    renderWithI18n(
      <WithOtherButton>
        <NumberWidget keyName="weight" value={72.125} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>,
    );
    const input = page.getByRole('spinbutton', { name: 'weight value' });
    await expect.element(input).toHaveValue('72,125');
    await input.click();
    await userEvent.keyboard('{End} kg');
    await leaveField();
    expect(commits).toEqual([]);

    await input.click();
    await userEvent.keyboard('{ArrowUp}');
    await expect.element(input).toHaveValue('73,125');
    await leaveField();
    expect(commits).toEqual([73.125]);
  });

  test('a pasted line break ends the number, and what one types next stands behind it', async () => {
    const commits: number[] = [];
    renderWithI18n(
      <WithOtherButton>
        <NumberWidget keyName="cost" value={5} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>,
    );
    const input = page.getByRole('spinbutton', { name: 'cost value' });
    const paste = (text: string) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', text);
      act(() => {
        input
          .element()
          .dispatchEvent(
            new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
          );
      });
    };

    await userEvent.clear(input);
    paste('12\n345');
    await leaveField();
    expect(input.element()).toBeInvalid();
    expect(commits).toEqual([]);

    await userEvent.clear(input);
    await userEvent.keyboard('3');
    paste('2\r\n');
    await userEvent.keyboard(',45');
    await leaveField();
    expect(commits).toEqual([32.45]);

    await userEvent.clear(input);
    pasteShopPrice(input.element(), '29<sup>99 €</sup><p>pro Nacht</p>', '2999 €\n\npro Nacht');
    await leaveField();
    expect(commits).toEqual([32.45, 29.99]);
  });

  test.each([
    {
      copied: 'by itself',
      html: '29<sup>99 €</sup>',
      plain: '2999 €\r\n',
      saves: [29.99, '29⁹⁹ €'],
    },
    {
      copied: 'as a link to the shop',
      html: '<a href="https://shop.example/tent">$1,299<sup>95</sup></a>',
      plain: '$1,29995',
      saves: [1299.95, '$1,299⁹⁵'],
    },
    {
      copied: 'with a currency in letters beyond ASCII',
      html: '29<sup>99 zł</sup>',
      plain: '2999 zł',
      saves: [29.99, '29⁹⁹ zł'],
    },
    {
      copied: 'with a currency in letters',
      html: '29<sup>99 Rs.</sup>',
      plain: '2999 Rs.',
      saves: [29.99, '29⁹⁹ Rs.'],
    },
    {
      copied: 'with its decimal sign',
      html: '29,<sup>99</sup> kr',
      plain: '29,99 kr',
      saves: [29.99, '29,99 kr'],
    },
    {
      copied: 'with the cell in front of it',
      html: '<table><tr><td>2</td><td>29<sup>99 €</sup></td></tr></table>',
      plain: '2\t2999 €',
      saves: ['2\t29⁹⁹ €'],
    },
    { copied: 'as a power', html: '10<sup>23</sup>', plain: '1023', saves: ['10²³'] },
    {
      copied: 'partly as a link',
      html: '€<a href="https://shop.example/tent">29<sup>99</sup></a>',
      plain: '€2999',
      saves: [29.99, '€29⁹⁹'],
    },
    {
      copied: 'behind a linked currency',
      html: '<a href="https://bank.example/euro">€</a>29<sup>99</sup>',
      plain: '€2999',
      saves: [29.99, '€29⁹⁹'],
    },
    {
      copied: 'in a bookmark',
      html: '29<sup><a name="price">99</a></sup> €',
      plain: '2999 €',
      saves: [29.99, '29⁹⁹ €'],
    },
    {
      copied: 'inside another raised part',
      html: '<span style="vertical-align: super">$29<sup>99</sup></span>',
      plain: '$2999',
      saves: [29.99, '$29⁹⁹'],
    },
  ])(
    'a price with small raised cents, $copied, is saved as it was printed',
    async ({ html, plain, saves }) => {
      const saved: (number | string)[] = [];
      const commit = (next: number | string) => void saved.push(next);
      renderWithI18n(
        <WithOtherButton>
          <NumberWidget keyName="rate" value={5} onCommit={commit} />
          <TextWidget keyName="offer" value="none" onCommit={commit} />
        </WithOtherButton>,
      );
      const rate = page.getByRole('spinbutton', { name: 'rate value' });
      const offer = page.getByRole('textbox', { name: 'offer value' });
      for (const field of [rate, offer]) {
        await userEvent.clear(field);
        pasteShopPrice(field.element(), html, plain);
        await leaveField();
      }
      expect(saved).toEqual(saves);
      if (saves.length === 1) expect(rate.element()).toHaveValue(saves[0]);
    },
  );

  test.each([
    ['one digit', 'EUR 250<sup><a href="#tax">1</a></sup>', 'EUR 2501', 'EUR 250^1'],
    [
      'two digits',
      'CHF 1’250<a href="#tax"><sup>12</sup></a> pro Monat',
      'CHF 1’25012 pro Monat',
      'CHF 1’250^12 pro Monat',
    ],
    [
      'digits raised one by one',
      'EUR 250<a href="#tax"><sup>1</sup><sup>2</sup></a>',
      'EUR 25012',
      'EUR 250^¹²',
    ],
    ['a bracket', 'EUR 250<sup><a href="#fn__1">1)</a></sup>', 'EUR 2501)', 'EUR 250^1)'],
    [
      'two numbers',
      'EUR 250<sup><a href="#a">1</a>,<a href="#b">2</a></sup>',
      'EUR 2501,2',
      'EUR 250^1,^2',
    ],
    ['small characters', 'EUR 250<a href="#tax">¹²</a>', 'EUR 250¹²', 'EUR 250^¹²'],
    ['Arabic digits', 'EUR 250<sup><a href="#tax">١٢٣</a></sup>', 'EUR 250١٢٣', 'EUR 250^١٢٣'],
    [
      'one digit and a line below',
      'EUR 250.<sup><a href="#tax">1</a></sup><p>pro Nacht</p>',
      'EUR 250.1\n\npro Nacht',
      'EUR 250.^1\tpro Nacht',
    ],
  ])(
    'a price with the linked number of a note, %s, is never read as one number',
    async (_, html, plain, shown) => {
      const saved: number[] = [];
      renderWithI18n(
        <WithOtherButton>
          <NumberWidget keyName="rate" value={5} onCommit={(next) => saved.push(next)} />
        </WithOtherButton>,
      );
      const rate = page.getByRole('spinbutton', { name: 'rate value' });
      await userEvent.clear(rate);
      pasteShopPrice(rate.element(), html, plain);
      await leaveField();
      await expect.element(rate).toHaveValue(shown);
      expect(rate.element()).toBeInvalid();
      expect(saved).toEqual([]);
    },
  );

  test('a date with the linked number of a note behind its day is never read as another day', async () => {
    const saved: string[] = [];
    renderWithI18n(
      <WithOtherButton>
        <DateWidget keyName="due" value="2026-01-05" onCommit={(next) => saved.push(next)} />
      </WithOtherButton>,
    );
    const due = page.getByRole('textbox', { name: 'due value' });
    await userEvent.clear(due);
    pasteShopPrice(due.element(), 'July 1<sup><a href="#n">2</a></sup>, 2026', 'July 12, 2026');
    await leaveField();
    await expect.element(due).toHaveValue('July 1^2, 2026');
    expect(due.element()).toBeInvalid();
    expect(saved).toEqual([]);
  });

  test.each([
    ['whose plain text says another price', 'EUR 250<sup><a href="#tax">1</a></sup>', 'EUR 2500'],
    ['of a price that is raised and linked', '<sup><a href="#tent">$29.99</a></sup>', '$29.99'],
  ])('a paste %s is left to the browser', (_, html, plain) => {
    renderWithI18n(<NumberWidget keyName="rate" value={5} onCommit={() => {}} />);
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/html', html);
    clipboardData.setData('text/plain', plain);
    const rate = page.getByRole('spinbutton', { name: 'rate value' }).element();
    const paste = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
    expect(rate.dispatchEvent(paste)).toBe(true);
  });

  test('an entry that is no number stays for correction and leaves the saved one alone', async () => {
    const commits: number[] = [];
    renderWithI18n(
      <WithOtherButton>
        <NumberWidget keyName="cost" value={5} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>,
    );
    const input = page.getByRole('spinbutton', { name: 'cost value' });
    for (const text of ['8 or 9', '12345678901234567891']) {
      await userEvent.clear(input);
      await userEvent.keyboard(text);
      await leaveField();
      expect(input.element()).toHaveValue(text);
      expect(input.element()).toBeInvalid();
      expect(input.element()).toHaveAccessibleDescription(/number/i);
      expect(commits).toEqual([]);
    }
    await input.fill('8.25 kg');
    await leaveField();
    expect(commits).toEqual([8.25]);
  });

  test('returning to the original number leaves the newer number in place', async () => {
    const commits: number[] = [];
    const field = (value: number) => (
      <WithOtherButton>
        <NumberWidget keyName="count" value={value} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>
    );
    const view = renderWithI18n(field(0));
    const input = page.getByRole('spinbutton', { name: 'count value' });
    await userEvent.fill(input, '5');
    view.rerender(field(5));
    await userEvent.fill(input, '0');
    await leaveField();

    expect(commits).toEqual([]);
    await expect.element(input).toHaveValue('5');
  });

  test('emptying a number brings it back and saves nothing', async () => {
    const commits: number[] = [];
    renderWithI18n(
      <WithOtherButton>
        <NumberWidget keyName="count" value={7} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>,
    );
    const input = page.getByRole('spinbutton', { name: 'count value' });
    await userEvent.clear(input);
    await leaveField();

    await expect.element(input).toHaveValue('7');
    expect(commits).toEqual([]);
  });

  test.each([
    ['is about to close', () => window.dispatchEvent(new Event('beforeunload'))],
    ['is left', () => window.dispatchEvent(new PageTransitionEvent('pagehide'))],
    ['is hidden', hidePage],
  ])('a text field saves what it holds when the page %s', async (_moment, leavePage) => {
    const commits: string[] = [];
    renderWithI18n(
      <TextWidget keyName="driver" value="Bea" onCommit={(next) => commits.push(next)} />,
    );
    await userEvent.fill(page.getByRole('textbox', { name: 'driver value' }), 'Bea and Jo');

    leavePage();

    expect(commits).toEqual(['Bea and Jo']);
  });

  test('a number that cannot be read stays for correction when the page is hidden', async () => {
    const commits: number[] = [];
    renderWithI18n(
      <WithOtherButton>
        <NumberWidget keyName="count" value={7} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>,
    );
    const input = page.getByRole('spinbutton', { name: 'count value' });
    await userEvent.fill(input, '12 to 15');

    hidePage();
    hidePage();

    expect(input.element()).toHaveValue('12 to 15');
    expect(commits).toEqual([]);
    await leaveField();
    expect(input.element()).toHaveValue('12 to 15');
    expect(input.element()).toBeInvalid();
    await userEvent.fill(input, '12');
    hidePage();
    expect(commits).toEqual([12]);
  });

  test('a text field stays open while someone else changes its value to a link', async () => {
    const commits: string[] = [];
    const field = (value: string) => (
      <TextWidget keyName="site" value={value} onCommit={(next) => commits.push(next)} />
    );
    const view = renderWithI18n(field('first draft'));
    const textarea = page.getByRole('textbox', { name: 'site value' });
    await userEvent.fill(textarea, 'my notes');
    view.rerender(field('https://example.com'));

    await expect.element(textarea).toHaveFocus();
    await expect.element(textarea).toHaveValue('my notes');
    await userEvent.keyboard('{Enter}');
    expect(commits).toEqual(['my notes']);
  });

  test.each([
    { reportedBy: 'isComposing', event: { isComposing: true } },
    { reportedBy: 'keyCode 229', event: { keyCode: 229 } },
  ])(
    'Enter that picks a character in an input method ($reportedBy) keeps the text field open',
    async ({ event }) => {
      const commits: string[] = [];
      renderWithI18n(
        <TextWidget keyName="memo" value="memo" onCommit={(next) => commits.push(next)} />,
      );
      const textarea = page.getByRole('textbox', { name: 'memo value' });
      await userEvent.fill(textarea, 'メモ');
      fireEvent.keyDown(textarea.element(), { key: 'Enter', ...event });

      await expect.element(textarea).toHaveFocus();
      expect(commits).toEqual([]);
    },
  );

  test('Enter in an empty number or date field of a new property submits no value', async () => {
    const submitted: unknown[] = [];
    const commits: unknown[] = [];
    renderWithI18n(
      <>
        <NumberWidget
          keyName="count"
          value={0}
          onCommit={(next) => commits.push(next)}
          onSubmit={(next) => submitted.push(next)}
        />
        <DateWidget
          keyName="due"
          value="2026-01-05"
          onCommit={(next) => commits.push(next)}
          onSubmit={(next) => submitted.push(next)}
        />
      </>,
    );
    const number = page.getByRole('spinbutton', { name: 'count value' });
    await userEvent.fill(number, '');
    await userEvent.keyboard('{Enter}');
    const date = page.getByRole('textbox', { name: 'due value' });
    await userEvent.fill(date, '');
    await userEvent.keyboard('{Enter}');

    expect(submitted).toEqual([null, null]);
    expect(commits).toEqual([]);
  });

  test('an impossible date stays marked until corrected or dismissed', async () => {
    const commits: string[] = [];
    renderWithI18n(
      <WithOtherButton>
        <DateWidget keyName="due" value="2026-04-03" onCommit={(next) => commits.push(next)} />
      </WithOtherButton>,
    );
    const input = page.getByRole('textbox', { name: 'due value' });

    await input.fill('Apr 16, 202');
    await userEvent.tab();
    expect(input.element()).toHaveValue('Apr 16, 202');
    expect(input.element()).toBeInvalid();
    expect(input.element()).toHaveAccessibleDescription(
      /^Write a date like [A-Z][a-z]{2} \d{1,2}, \d{4}\.$/,
    );

    await input.fill('4/31/26');
    await leaveField();
    expect(input.element()).toHaveValue('4/31/26');
    expect(input.element()).toBeInvalid();

    await input.fill('tomorrow');
    await userEvent.keyboard('{Enter}');
    expect(input.element()).toHaveValue('tomorrow');
    expect(input.element()).toBeInvalid();
    await input.click();
    await userEvent.keyboard('{Escape}');
    expect(input.element()).toHaveValue('Apr 3, 2026');
    expect(input.element()).toBeValid();
    expect(input.element()).not.toHaveAccessibleDescription();

    await input.fill('Apr 16 2026');
    await userEvent.tab();
    expect(commits).toEqual(['2026-04-16']);
  });

  test("someone else's newer date replaces a mistake, but not a text being typed", async () => {
    const commits: string[] = [];
    const field = (value: string) => (
      <WithOtherButton>
        <DateWidget keyName="due" value={value} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>
    );
    const view = renderWithI18n(field('2026-04-03'));
    const input = page.getByRole('textbox', { name: 'due value' });

    await input.fill('4/31/26');
    await leaveField();
    expect(input.element()).toBeInvalid();
    view.rerender(field('2026-06-01'));
    await expect.element(input).toHaveValue('Jun 1, 2026');
    expect(input.element()).toBeValid();

    await input.fill('4/31/26');
    view.rerender(field('2026-06-02'));
    await expect.element(input).toHaveValue('4/31/26');
    await userEvent.keyboard('{Escape}');
    await expect.element(input).toHaveValue('Jun 2, 2026');
    expect(commits).toEqual([]);
  });

  test.each([
    { locale: 'fr', shown: '5 janv. 2026', typed: '3/12/2026' },
    { locale: 'fr', shown: '5 janv. 2026', typed: '3 déc. 2026' },
    { locale: 'fr', shown: '5 janv. 2026', typed: 'Dec 3, 2026' },
    { locale: 'fr', shown: '5 janv. 2026', typed: '03/12/26' },
    { locale: 'pl', shown: '5 sty 2026', typed: '03.12.26' },
    { locale: 'pl', shown: '5 sty 2026', typed: '3/12/2026' },
    { locale: 'zh-Hans', shown: '2026-01-05', typed: '26/12/3' },
    { locale: 'zh-Hans', shown: '2026-01-05', typed: '2026/12/3' },
    { locale: 'ur', shown: '5/1/2026', typed: '3/12/2026' },
    { locale: 'hi', shown: '05/01/2026', typed: '3/12/2026' },
    { locale: 'bn', shown: '5/1/2026', typed: '3/12/2026' },
    { locale: 'bn', shown: '5/1/2026', typed: '৩/১২/২০২৬' },
    { locale: 'ko', shown: '2026.01.05', typed: '2026. 12. 3.' },
    { locale: 'ko', shown: '2026.01.05', typed: '2026-12-03' },
  ] as const)(
    'in $locale the date field shows $shown and reads $typed',
    async ({ locale, shown, typed }) => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 3, 1) });
      onTestFinished(() => {
        vi.useRealTimers();
        return act(() => dynamicActivate('en'));
      });
      await act(() => dynamicActivate(locale));
      const commits: string[] = [];
      renderWithI18n(
        <DateWidget keyName="due" value="2026-01-05" onCommit={(next) => commits.push(next)} />,
      );
      const input = page.getByTestId('date-widget').getByRole('textbox');
      expect.soft(input.element()).toHaveValue(shown);
      await userEvent.fill(input, typed);
      await userEvent.keyboard('{Enter}');
      expect(commits).toEqual(['2026-12-03']);
    },
  );

  test('a new date property in French saves the day before the month', async () => {
    onTestFinished(() => act(() => dynamicActivate('en')));
    await act(() => dynamicActivate('fr'));
    const submitted: unknown[] = [];
    renderWithI18n(
      <DateWidget
        keyName="due"
        value=""
        onCommit={() => undefined}
        onSubmit={(next) => submitted.push(next)}
      />,
    );
    await userEvent.fill(page.getByTestId('date-widget').getByRole('textbox'), '3/12/2026');
    await userEvent.keyboard('{Enter}');
    expect(submitted).toEqual(['2026-12-03']);
  });

  test('Enter with key code 229 in an edited date field keeps the field open', async () => {
    const commits: string[] = [];
    renderWithI18n(
      <DateWidget keyName="due" value="2026-01-05" onCommit={(next) => commits.push(next)} />,
    );
    const input = page.getByRole('textbox', { name: 'due value' });
    await userEvent.fill(input, 'Feb 7, 2026');
    fireEvent.keyDown(input.element(), { key: 'Enter', keyCode: 229 });

    await expect.element(input).toHaveFocus();
    expect(commits).toEqual([]);
  });
});

async function openCalendar(value: string, typed?: string) {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 23) });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const commits: string[] = [];
  renderWithI18n(
    <DateWidget keyName="due" value={value} onCommit={(next) => commits.push(next)} />,
  );
  const input = page.getByTestId('date-widget').getByRole('textbox');
  await input.click();
  if (typed) await input.fill(typed);
  await userEvent.keyboard('{ArrowDown}');
  await expect.element(page.getByRole('grid')).toBeVisible();
  const calendar = page.getByRole('dialog', { name: 'due' });
  await expect.poll(() => calendar.element().contains(document.activeElement)).toBe(true);
  return commits;
}

describe('the calendar of a date field', () => {
  test('picking the saved day drops a mistake and closes the calendar', async () => {
    const commits = await openCalendar('2026-12-23', '4/31/26');
    const input = page.getByTestId('date-widget').getByRole('textbox', { includeHidden: true });
    await expect.element(input).toHaveValue('4/31/26');

    await page.getByRole('button', { name: /December 23, 2026, Selected$/ }).click();

    await expect.element(page.getByRole('dialog', { name: 'due' })).not.toBeInTheDocument();
    await expect.element(input).toHaveValue('Dec 23, 2026');
    expect(commits).toEqual([]);
  });

  test('in December, the next month opens and its dates can be picked', async () => {
    const commits = await openCalendar('2026-12-23');
    await expect
      .element(
        page.getByRole('button', {
          name: 'Today, Wednesday, December 23, 2026, Selected',
          exact: true,
        }),
      )
      .toBeVisible();
    await page.getByRole('button', { name: 'Next month' }).click();
    await page.getByRole('button', { name: /January 7, 2027/ }).click();
    expect(commits).toEqual(['2027-01-07']);
  });

  test.each([
    { value: '1850-06-15', shown: 'June 1850', before: 'May 1850', after: 'July 1850' },
    { value: '2300-06-15', shown: 'June 2300', before: 'May 2300', after: 'July 2300' },
    { value: '0001-06-15', shown: 'June 1', before: 'May 1', after: 'July 1' },
  ])(
    'a date stored as $value is shown, and can be moved a month either way or back to this year',
    async ({ value, shown, before, after }) => {
      const commits = await openCalendar(value);
      const grid = (name: string) => page.getByRole('grid', { name, exact: true });
      await expect.element(grid(shown)).toBeVisible();
      await page.getByRole('button', { name: 'Previous month' }).click();
      await expect.element(grid(before)).toBeVisible();
      await page.getByRole('button', { name: 'Next month' }).click();
      await page.getByRole('button', { name: 'Next month' }).click();
      await expect.element(grid(after)).toBeVisible();
      await page.getByRole('combobox', { name: 'Year' }).selectOptions('2026');
      await expect.element(grid('July 2026')).toBeVisible();
      expect(commits).toEqual([]);
    },
  );

  test.each([
    { value: '0001-01-15', button: 'Previous month' },
    { value: '9999-12-15', button: 'Next month' },
  ])('it stops at $value, past which a date cannot be stored', async ({ value, button }) => {
    await openCalendar(value);
    await expect
      .element(page.getByRole('button', { name: button }))
      .toHaveAttribute('aria-disabled', 'true');
  });

  test('its words and the first day of its weeks follow the app language', async () => {
    onTestFinished(() => act(() => dynamicActivate('en')));
    await act(() => dynamicActivate('fr'));
    await openCalendar('2027-01-07');
    const grid = page.getByRole('grid', { name: 'janvier 2027', exact: true });
    await expect.element(grid).toBeVisible();
    await expect.element(page.getByRole('status')).toHaveTextContent('janvier 2027');
    await expect.element(grid.getByText('J', { exact: true })).toBeVisible();
    await expect.element(grid.getByRole('button', { name: /^jeudi 7 janvier 2027/ })).toBeVisible();
    await expect
      .element(
        page
          .getByRole('combobox', { name: 'Mois', exact: true })
          .getByRole('option', { name: 'janv.', exact: true }),
      )
      .toBeInTheDocument();
    await expect.element(page.getByRole('combobox', { name: 'Année', exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Mois précédent' })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Mois suivant' })).toBeVisible();
    const weekStarts = grid.getByRole('row').first().getByRole('button').first();
    await expect.element(weekStarts).toHaveAccessibleName('lundi 28 décembre 2026');
  });
});

describe('the calendar of a date field, as the app draws it', () => {
  withAppStylesheet();

  test.each([
    { name: 'Month', colors: 'usual' },
    { name: 'Year', colors: 'usual' },
    { name: 'Month', colors: 'forced' },
  ])(
    'the $name list shows when the keyboard is on it, in $colors colors',
    async ({ name, colors }) => {
      if (colors === 'forced') await emulateForcedColors('light');
      await openCalendar('2026-12-23');
      const list = page.getByRole('combobox', { name, exact: true });
      const drawn = () => {
        const { boxShadow, outlineStyle, outlineWidth } = getComputedStyle(
          list.element().parentElement as HTMLElement,
        );
        return `${boxShadow} ${outlineStyle} ${outlineWidth}`;
      };
      const without = drawn();
      for (let step = 0; step < 6 && document.activeElement !== list.element(); step += 1)
        await userEvent.tab();
      await expect.element(list).toHaveFocus();
      expect(drawn()).not.toBe(without);
    },
  );
});
