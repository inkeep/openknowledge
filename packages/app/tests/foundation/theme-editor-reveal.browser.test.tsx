import { deriveSavedThemeName } from '@inkeep/openknowledge-core/theme/theme-plugins';
import { prettyDOM, screen, waitFor, within } from '@testing-library/react';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from '@/cloud-web/cloud-web-shell.test-helper';

const PALETTE = {
  base00: '#0f1419',
  base01: '#131721',
  base02: '#272d38',
  base03: '#3e4b59',
  base04: '#bfbdb6',
  base05: '#e6e1cf',
  base06: '#e6e1cf',
  base07: '#f3f4f5',
  base08: '#f07178',
  base09: '#ff8f40',
  base0A: '#ffb454',
  base0B: '#b8cc52',
  base0C: '#95e6cb',
  base0D: '#59c2ff',
  base0E: '#d2a6ff',
  base0F: '#e6b673',
};
const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
const OPEN_TIMEOUT_MS = 5_000;
const SETTLED_FRAMES = 10;
const MAX_SETTLE_FRAMES = 600;
const RE_ENTRY_OBSERVED_FRAMES = 30;

let stylesheet: HTMLStyleElement;
let initialViewport = { width: 0, height: 0 };
let headBaseline = new Set<Element>();
let rootAttributeBaseline: [string, string][] = [];

function renderSettings(names: readonly string[]): void {
  renderCloudWebAt('/~/account/appearance', {
    themes: names.map((name) => {
      const derived = deriveSavedThemeName(name);
      if (!derived.ok) throw new Error(`${name} cannot name a saved theme`);
      return {
        id: derived.id,
        scheme: { name: derived.name, author: null, variant: 'dark', palette: PALETTE },
      };
    }),
  });
}

function settingsContent(): HTMLElement {
  return screen.getByRole('main');
}

async function openColorThemes(): Promise<void> {
  const trigger = await screen.findByRole(
    'button',
    { name: 'Change color themes' },
    { timeout: OPEN_TIMEOUT_MS },
  );
  if (trigger.getAttribute('aria-expanded') !== 'true') await userEvent.click(trigger);
}

async function findPencil(name: string): Promise<HTMLElement> {
  await openColorThemes();
  const content = settingsContent();
  return screen.findByRole(
    'button',
    { name: `Edit ${name}` },
    {
      timeout: OPEN_TIMEOUT_MS,
      onTimeout: (error) => {
        error.message += `\n\nSettings content after loading modules:\n${prettyDOM(content)}`;
        return error;
      },
    },
  );
}

function nextFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

async function scrollSettled(container: HTMLElement): Promise<void> {
  let previous = container.scrollTop;
  let stillFrames = 0;
  for (let frame = 0; frame < MAX_SETTLE_FRAMES; frame += 1) {
    await nextFrame();
    stillFrames = container.scrollTop === previous ? stillFrames + 1 : 0;
    previous = container.scrollTop;
    if (stillFrames >= SETTLED_FRAMES) return;
  }
  throw new Error(`the settings content was still scrolling after ${MAX_SETTLE_FRAMES} frames`);
}

function recordScrollTop(): () => number[] {
  const samples = [settingsContent().scrollTop];
  let handle = requestAnimationFrame(function sample() {
    const container = screen.queryByRole('main');
    if (container !== null) samples.push(container.scrollTop);
    handle = requestAnimationFrame(sample);
  });
  const stop = () => {
    cancelAnimationFrame(handle);
    return samples;
  };
  onTestFinished(() => {
    stop();
  });
  return stop;
}

function recordReveals(): { from: number; to: number }[] {
  const reveals: { from: number; to: number }[] = [];
  const reveal = Element.prototype.scrollIntoView;
  const spy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (
    this: Element,
    options,
  ) {
    const from = settingsContent().scrollTop;
    reveal.call(this, options);
    reveals.push({ from, to: settingsContent().scrollTop });
  });
  onTestFinished(() => spy.mockRestore());
  return reveals;
}

function measureEditor(name: string) {
  const container = settingsContent();
  const editor = screen.getByRole('region', { name: `Editing ${name}` });
  const heading = within(editor).getByRole('heading', { name: `Editing ${name}` });
  const viewTop = container.getBoundingClientRect().top + container.clientTop;
  const viewBottom = viewTop + container.clientHeight;
  const headingBox = heading.getBoundingClientRect();
  const editorBox = editor.getBoundingClientRect();
  return {
    viewTop,
    viewBottom,
    headingTop: headingBox.top,
    headingBottom: headingBox.bottom,
    editorHeight: editorBox.height,
    editorVisible: Math.max(
      0,
      Math.min(editorBox.bottom, viewBottom) - Math.max(editorBox.top, viewTop),
    ),
    clientHeight: container.clientHeight,
    scrollTop: container.scrollTop,
  };
}

function revealShortfalls(name: string): string[] {
  const measured = measureEditor(name);
  const detail = JSON.stringify(measured);
  const shortfalls: string[] = [];
  if (measured.headingTop < measured.viewTop - 1) {
    shortfalls.push(
      `the "Editing ${name}" heading starts above the settings content's visible area: ${detail}`,
    );
  }
  if (measured.headingBottom > measured.viewBottom + 1) {
    shortfalls.push(
      `the "Editing ${name}" heading ends below the settings content's visible area: ${detail}`,
    );
  }
  if (measured.editorVisible < Math.min(measured.editorHeight, measured.clientHeight) / 2) {
    shortfalls.push(
      `the ${name} editor fills less than half of the settings content's visible area: ${detail}`,
    );
  }
  return shortfalls;
}

function expectEditorRevealed(name: string): void {
  expect(revealShortfalls(name)).toEqual([]);
}

function expectEditorHiddenAt(name: string, scrollTop: number): void {
  settingsContent().scrollTo({ top: scrollTop, behavior: 'instant' });
  expect(
    revealShortfalls(name),
    `the ${name} editor must open unrevealed at scrollTop ${scrollTop}, or the reveal is not what showed it`,
  ).not.toEqual([]);
}

function describeFocus(element: Element | null): string {
  if (element === null) return 'nothing';
  if (element === document.body) return '<body>';
  const label = element.getAttribute('aria-label') ?? element.getAttribute('data-testid') ?? '';
  return `<${element.tagName.toLowerCase()}${label ? ` ${label}` : ''}>`;
}

function expectFocusOnCreateTile(): void {
  const createTile = screen.getByRole('button', { name: 'Create new theme' });
  const focused = document.activeElement;
  expect(
    focused === createTile,
    `focus is on ${describeFocus(focused)}, not the "Create new theme" tile`,
  ).toBe(true);
}

function expectFocusInsideEditor(name: string): void {
  const editor = screen.getByRole('region', { name: `Editing ${name}` });
  const focused = document.activeElement;
  expect(
    editor.contains(focused),
    `focus is on ${describeFocus(focused)}, outside the "Editing ${name}" editor`,
  ).toBe(true);
}

async function expectEditorOpened(name: string): Promise<void> {
  const inViewWithFocus = () => {
    expectEditorRevealed(name);
    expectFocusInsideEditor(name);
  };
  await waitFor(inViewWithFocus, { timeout: OPEN_TIMEOUT_MS });
  await scrollSettled(settingsContent());
  inViewWithFocus();
}

type FocusLanding = { target: Element; label: string; underAriaHidden: boolean };

function focusLabel(element: Element): string {
  if (element instanceof HTMLInputElement) {
    const fieldLabel = element.labels?.[0]?.textContent?.trim();
    if (fieldLabel) return fieldLabel;
  }
  return describeFocus(element);
}

function recordFocusLandings(): FocusLanding[] {
  const landings: FocusLanding[] = [];
  const record = (event: FocusEvent) => {
    if (!(event.target instanceof Element)) return;
    landings.push({
      target: event.target,
      label: focusLabel(event.target),
      underAriaHidden: event.target.closest('[aria-hidden="true"]') !== null,
    });
  };
  document.addEventListener('focusin', record, true);
  onTestFinished(() => {
    document.removeEventListener('focusin', record, true);
  });
  return landings;
}

function describeLandings(landings: FocusLanding[]): string {
  return landings
    .map((landing) => `${landing.label}${landing.underAriaHidden ? ' (aria-hidden)' : ''}`)
    .join(' → ');
}

async function emulateReducedMotion(): Promise<void> {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
}

async function createAndEdit(name: string, submit: PressedBy): Promise<number> {
  const container = settingsContent();
  const dialog = await openNameDialog();
  const nameField = within(dialog).getByLabelText('Theme name');
  await userEvent.fill(nameField, name);
  const form = nameField.closest('form');
  if (form === null) throw new Error('the theme name must belong to its creation form');
  const submissions: Event[] = [];
  const recordSubmit = (event: Event) => submissions.push(event);
  form.addEventListener('submit', recordSubmit);
  onTestFinished(() => form.removeEventListener('submit', recordSubmit));
  const documentUrl = location.href;
  const scrollTopAtSubmit = container.scrollTop;
  if (submit === 'pointer') {
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create & edit' }));
  } else {
    await userEvent.keyboard('{Enter}');
  }
  await nameDialogGone();
  await screen.findByRole('heading', { name: `Editing ${name}` }, { timeout: OPEN_TIMEOUT_MS });
  expect(submissions).toHaveLength(1);
  expect(submissions[0]?.defaultPrevented).toBe(true);
  expect(location.href).toBe(documentUrl);
  return scrollTopAtSubmit;
}

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
  initialViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(DESKTOP_VIEWPORT.width, DESKTOP_VIEWPORT.height);
});

afterAll(async () => {
  stylesheet.remove();
  await page.viewport(initialViewport.width, initialViewport.height);
});

beforeEach(() => {
  headBaseline = new Set(document.head.children);
  rootAttributeBaseline = [...document.documentElement.attributes].map((attribute) => [
    attribute.name,
    attribute.value,
  ]);
});

afterEach(() => {
  cleanupCloudWeb();
  for (const element of Array.from(document.head.children)) {
    if (!headBaseline.has(element)) element.remove();
  }
  const root = document.documentElement;
  for (const attribute of Array.from(root.attributes)) root.removeAttribute(attribute.name);
  for (const [name, value] of rootAttributeBaseline) root.setAttribute(name, value);
});

type PressedBy = 'pointer' | 'keyboard';

async function press(control: HTMLElement, by: PressedBy): Promise<void> {
  if (by === 'pointer') {
    await userEvent.click(control);
    return;
  }
  control.focus();
  await userEvent.keyboard('{Enter}');
}

async function openNameDialog(): Promise<HTMLElement> {
  await userEvent.click(await screen.findByRole('button', { name: 'Create new theme' }));
  return screen.findByRole('dialog', { name: 'Name your theme' });
}

async function nameDialogGone(): Promise<void> {
  await waitFor(
    () => expect(screen.queryByRole('dialog', { name: 'Name your theme' })).toBeNull(),
    { timeout: OPEN_TIMEOUT_MS },
  );
}

test("a theme's editor opens in view with the focus in it, from its pencil, another theme's pencil and Create & edit with or without another editor open, and a dismissed name leaves the focus on its tile", async () => {
  renderSettings(['Ocean', 'Reef']);

  for (const [name, by] of [
    ['Ocean', 'pointer'],
    ['Reef', 'keyboard'],
  ] as const) {
    const pencil = await findPencil(name);
    pencil.scrollIntoView({ block: 'end' });
    const scrollTopAtOpen = settingsContent().scrollTop;
    await press(pencil, by);
    await screen.findByRole('heading', { name: `Editing ${name}` }, { timeout: OPEN_TIMEOUT_MS });
    await expectEditorOpened(name);
    expectEditorHiddenAt(name, scrollTopAtOpen);
  }

  await userEvent.click(screen.getByRole('button', { name: 'Hide Reef editor' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Editing Reef' })).toBeNull(), {
    timeout: OPEN_TIMEOUT_MS,
  });

  for (const dismiss of ['Escape', 'Cancel']) {
    const dialog = await openNameDialog();
    if (dismiss === 'Escape') await userEvent.keyboard('{Escape}');
    else await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await nameDialogGone();
    await waitFor(expectFocusOnCreateTile, { timeout: OPEN_TIMEOUT_MS });
    await scrollSettled(settingsContent());
    expectFocusOnCreateTile();
  }

  for (const [name, by] of [
    ['Lagoon', 'pointer'],
    ['Cove', 'keyboard'],
    ['Atoll', 'pointer'],
  ] as const) {
    const landings = recordFocusLandings();
    const scrollTopAtSubmit = await createAndEdit(name, by);
    await expectEditorOpened(name);
    expect(
      landings.some((landing) => landing.label === 'Theme name'),
      `the focus recorder must have heard the name field take focus: ${describeLandings(landings)}`,
    ).toBe(true);
    const editor = screen.getByRole('region', { name: `Editing ${name}` });
    const firstInEditor = landings.find((landing) => editor.contains(landing.target));
    expect(
      firstInEditor?.underAriaHidden,
      `focus must first land in the new editor once the name dialog stops hiding it: ${describeLandings(landings)}`,
    ).toBe(false);
    expectEditorHiddenAt(name, scrollTopAtSubmit);
  }
});

test('with reduced motion the editor is in view without a scroll to watch, and coming back to the page with it open starts at the top', async () => {
  renderSettings(['Ocean']);
  const pencil = await findPencil('Ocean');
  await emulateReducedMotion();
  const container = settingsContent();
  pencil.scrollIntoView({ block: 'nearest' });
  const scrollTopAtOpen = container.scrollTop;
  const reveals = recordReveals();

  await userEvent.click(pencil);

  await expectEditorOpened('Ocean');
  expect(container.scrollTop).not.toBe(scrollTopAtOpen);
  expect(reveals, 'one step must take the page from the pencil to the editor').toEqual([
    { from: scrollTopAtOpen, to: container.scrollTop },
  ]);

  await userEvent.click(screen.getByRole('link', { name: 'Profile' }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Editing Ocean' })).toBeNull(), {
    timeout: OPEN_TIMEOUT_MS,
  });
  settingsContent().scrollTop = 0;
  const stopReEntryPath = recordScrollTop();
  await userEvent.click(screen.getByRole('link', { name: 'Appearance and editing' }));
  await screen.findByRole('heading', { name: 'Editing Ocean' }, { timeout: OPEN_TIMEOUT_MS });
  for (let frame = 0; frame < RE_ENTRY_OBSERVED_FRAMES; frame += 1) await nextFrame();

  const reEntryPath = stopReEntryPath();
  expect(settingsContent().scrollHeight).toBeGreaterThan(settingsContent().clientHeight);
  const afterReEntry = measureEditor('Ocean');
  expect(
    afterReEntry.headingTop,
    `the editor must still sit below the fold: ${JSON.stringify(afterReEntry)}`,
  ).toBeGreaterThanOrEqual(afterReEntry.viewBottom);
  expect(new Set(reEntryPath), `scrollTop moved through ${reEntryPath.join(',')}`).toEqual(
    new Set([0]),
  );
});
