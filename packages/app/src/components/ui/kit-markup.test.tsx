import { I18nProvider } from '@lingui/react';
import { RefreshCw } from 'lucide-react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { i18n } from '@/lib/i18n';
import { Alert } from './alert';
import { Button } from './base-button';
import { Progress } from './base-progress';
import { Separator } from './base-separator';
import { Spinner } from './spinner';

function markup(ui: ReactNode) {
  return renderToStaticMarkup(<I18nProvider i18n={i18n}>{ui}</I18nProvider>);
}

function attributes(html: string, slot?: string) {
  const tag = (
    slot === undefined ? /<[a-z][^>]*>/ : new RegExp(`<[^>]*data-slot="${slot}"[^>]*>`)
  ).exec(html)?.[0];
  if (tag === undefined) throw new Error(`no ${slot ?? 'element'} in ${html}`);
  return Object.fromEntries(
    [...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value]),
  );
}

test('a separator is announced, with its orientation, only when it is not decorative', () => {
  const decorative = attributes(markup(<Separator orientation="vertical" />));
  expect(decorative).toMatchObject({ role: 'none' });
  expect(decorative).not.toHaveProperty('aria-orientation');
  expect(attributes(markup(<Separator decorative={false} orientation="vertical" />))).toMatchObject(
    { role: 'separator', 'aria-orientation': 'vertical' },
  );
});

test('an alert interrupts unless its caller gives it another role', () => {
  expect(attributes(markup(<Alert>Disk is full</Alert>))).toMatchObject({ role: 'alert' });
  expect(attributes(markup(<Alert role="note">Part of a plugin</Alert>))).toMatchObject({
    role: 'note',
  });
});

test('a spinner says that something is loading unless its caller names it or hides it', () => {
  expect(attributes(markup(<Spinner />))).toMatchObject({
    role: 'status',
    'aria-label': 'Loading',
  });
  expect(
    attributes(markup(<Spinner icon={RefreshCw} aria-label="Syncing project" />)),
  ).toMatchObject({
    role: 'status',
    'aria-label': 'Syncing project',
    class: expect.stringContaining('lucide-refresh-cw'),
  });
  expect(attributes(markup(<Spinner aria-hidden="true" />))).toMatchObject({
    'aria-hidden': 'true',
  });
});

test('a disabled button is no stop for code that looks for the next control by tabindex', () => {
  expect(attributes(markup(<Button disabled>Retry</Button>))).not.toHaveProperty('tabindex');
  expect(attributes(markup(<Button>Dismiss</Button>))).toHaveProperty('tabindex', '0');
});

test.each([
  [{ value: 42 }, '42', 'width:42%'],
  [{ value: null }, undefined, undefined],
  [{ value: null, indeterminateFillPercent: 30 }, undefined, 'width:30%'],
  [{ value: 90, indeterminateFillPercent: 40 }, '90', 'width:90%'],
])('a progress bar with %o announces %s and paints %s', (props, announced, painted) => {
  const html = markup(<Progress {...props} aria-label="Downloading" />);
  const bar = attributes(html);
  expect(bar).toMatchObject({ role: 'progressbar', 'aria-label': 'Downloading' });
  expect(bar['aria-valuenow']).toBe(announced);
  const { style } = attributes(html, 'progress-indicator');
  if (painted === undefined) expect(style ?? '').not.toContain('width');
  else expect(style).toContain(painted);
});

test("a progress bar without a value has no text of its own, and keeps its caller's", () => {
  expect(
    attributes(markup(<Progress value={null} aria-label="Sending report" />)),
  ).not.toHaveProperty('aria-valuetext');
  expect(
    attributes(
      markup(<Progress value={null} aria-label="Sending report" aria-valuetext="Waiting" />),
    ),
  ).toMatchObject({ 'aria-valuetext': 'Waiting' });
});
