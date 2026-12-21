// @vitest-environment jsdom

import { PREVIEW_THEME_TOKENS } from '@inkeep/openknowledge-core';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { GET, generateStaticParams } from '@/app/html-preview/[id]/route';
import { HtmlPreview } from './html-preview.tsx';

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

const BLOCK_A = 'a'.repeat(64);
const BLOCK_B = 'b'.repeat(64);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(id: string) {
  act(() => root.render(createElement(HtmlPreview, { id, reserve: 'h-40' })));
  const iframe = container.querySelector('iframe');
  expect.assert(iframe);
  return iframe;
}

function report(iframe: HTMLIFrameElement, height: number, width = iframe.clientWidth) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'ok-preview-height', height, width },
        source: iframe.contentWindow,
        origin: 'null',
      }),
    );
  });
}

describe('HtmlPreview space reservation', () => {
  test('adopts the height the iframe reports', () => {
    const frame = render(BLOCK_A);
    Object.defineProperty(frame, 'clientHeight', {
      get: () => Math.max(328, Number.parseFloat(frame.style.minHeight) || 0),
    });
    report(frame, 304.625);
    report(frame, 328);
    expect(frame.style.minHeight).toBe('');
    report(frame, 419.875);
    expect(frame.style.minHeight).toBe('420px');
    report(frame, 362.25);
    expect(frame.style.minHeight).toBe('420px');
  });

  test('does not lend one block its neighbour’s measured height', () => {
    const first = render(BLOCK_A);
    const source = first.contentWindow;
    expect.assert(source);
    const next = render(BLOCK_B);
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'ok-preview-height', height: 512, width: next.clientWidth },
          source,
          origin: 'null',
        }),
      );
    });
    expect(next.style.minHeight).toBe('');
  });

  test('does not recall a height measured at a different viewport width', () => {
    const frame = render(BLOCK_A);
    Object.defineProperty(frame, 'clientHeight', {
      get: () => Number.parseFloat(frame.style.minHeight) || 0,
    });
    Object.defineProperty(frame, 'clientWidth', { value: 356, configurable: true });
    report(frame, 422);
    expect(frame.style.minHeight).toBe('422px');
    Object.defineProperty(frame, 'clientWidth', { value: 802 });
    report(frame, 313);
    expect(frame.style.minHeight).toBe('313px');
    report(frame, 422, 356);
    expect(frame.style.minHeight).toBe('313px');
    Object.defineProperty(frame, 'clientWidth', { value: 541 });
    report(frame, 556, 540);
    expect(frame.style.minHeight).toBe('556px');
    report(frame, 433);
    expect(frame.style.minHeight).toBe('433px');
    report(frame, 556, 540);
    expect(frame.style.minHeight).toBe('433px');
    Object.defineProperty(frame, 'clientWidth', { value: 640 });
    report(frame, 500, 641);
    expect(frame.style.minHeight).toBe('500px');
  });

  test('drops a block’s remembered height when the code prop changes on a live root', () => {
    const frame = render(BLOCK_A);
    report(frame, 512);
    expect(frame.style.minHeight).toBe('512px');
    expect(render(BLOCK_B).style.minHeight).toBe('');
    expect(render(BLOCK_A).style.minHeight).toBe('');
  });

  test('clamps an implausible reported height', () => {
    const frame = render(BLOCK_A);
    report(frame, 6000);
    expect(frame.style.minHeight).toBe('5000px');
  });

  test('answers the frame even before a theme resolves', () => {
    const iframe = render(BLOCK_A);
    const sent: unknown[] = [];
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: (msg: unknown) => sent.push(msg) },
      configurable: true,
    });

    report(iframe, 300);

    expect(sent.length).toBeGreaterThan(0);
    expect(sent).toContainEqual({ type: 'ok-preview-theme', theme: undefined });
  });
});

describe('preview theme tokens track the editor', () => {
  const DARK_OVERRIDES = new Map([
    ['--border', 'docs card is lighter, so its border runs 14% alpha against the editor 10%'],
  ]);

  const tokensFrom = (html: string, selector: RegExp): Map<string, string> => {
    const block = selector.exec(html);
    if (!block) throw new Error(`no token block matching ${selector} in preview document`);
    return new Map(
      block[1]
        .split(';')
        .filter((decl) => decl.startsWith('--'))
        .map((decl) => {
          const colon = decl.indexOf(':');
          return [decl.slice(0, colon), decl.slice(colon + 1)] as const;
        }),
    );
  };

  const renderedTokens = async () => {
    const { id } = generateStaticParams()[0];
    const response = await GET(new Request(`https://openknowledge.ai/html-preview/${id}`), {
      params: Promise.resolve({ id }),
    });
    const html = await response.text();
    return {
      light: tokensFrom(html, /:root\{([^}]*)\}/),
      dark: tokensFrom(html, /:root\[data-theme="dark"\]\{([^}]*)\}/),
    };
  };

  test('light-theme values match the tokens the editor injects', async () => {
    const { light } = await renderedTokens();
    const shared = PREVIEW_THEME_TOKENS.filter((token) => light.has(token.name));

    expect(shared.length).toBeGreaterThan(0);
    expect(shared.map((token) => [token.name, light.get(token.name)])).toEqual(
      shared.map((token) => [token.name, token.light]),
    );
  });

  test('dark-theme values match except where the docs surface deliberately differs', async () => {
    const { dark } = await renderedTokens();
    const shared = PREVIEW_THEME_TOKENS.filter(
      (token) => dark.has(token.name) && !DARK_OVERRIDES.has(token.name),
    );

    expect(shared.length).toBeGreaterThan(0);
    expect(shared.map((token) => [token.name, dark.get(token.name)])).toEqual(
      shared.map((token) => [token.name, token.dark]),
    );
  });

  test('every declared dark override is still a real divergence', async () => {
    const { dark } = await renderedTokens();

    for (const [name] of DARK_OVERRIDES) {
      const token = PREVIEW_THEME_TOKENS.find((candidate) => candidate.name === name);
      expect(token, `${name} is no longer an injected token`).toBeDefined();
      expect(
        dark.get(name),
        `${name} now matches the editor; drop it from DARK_OVERRIDES`,
      ).not.toBe(token?.dark);
    }
  });
});
