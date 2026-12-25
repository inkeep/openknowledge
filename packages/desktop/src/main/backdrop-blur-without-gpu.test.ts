import { EventEmitter } from 'node:events';
import { expect, test } from 'vitest';
import { createBackdropBlurWithoutGpu } from './backdrop-blur-without-gpu.ts';

class PageStyles extends EventEmitter {
  readonly rules = new Map<string, string>();
  private inserted = 0;

  isDestroyed(): boolean {
    return false;
  }

  async insertCSS(css: string, options: { cssOrigin: 'user' }): Promise<string> {
    const key = `rule-${this.inserted++}`;
    this.rules.set(key, `${options.cssOrigin}: ${css}`);
    return key;
  }

  async removeInsertedCSS(key: string): Promise<void> {
    this.rules.delete(key);
  }

  loadDocument(): void {
    this.rules.clear();
    this.emit('dom-ready');
  }
}

function setUp(status: string) {
  const gpu = { status };
  const warnings: string[] = [];
  const blur = createBackdropBlurWithoutGpu({
    gpuCompositing: () => gpu.status,
    logger: { warn: (_fields, message) => warnings.push(message) },
  });
  const page = new PageStyles();
  blur.watch(page);
  return { gpu, warnings, blur, page };
}

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
const NO_BLUR = [expect.stringMatching(/^user: .*backdrop-filter: none !important/)];

test('a window drawn in software shows no backdrop blur, in each document it loads', () => {
  const { page } = setUp('disabled_software');
  page.loadDocument();
  expect([...page.rules.values()]).toEqual(NO_BLUR);
  page.loadDocument();
  expect([...page.rules.values()]).toEqual(NO_BLUR);
});

test('a window drawn by the graphics card keeps its backdrop blur', () => {
  const { page } = setUp('enabled');
  page.loadDocument();
  expect(page.rules.size).toBe(0);
});

test('an open window follows the graphics status when it changes, once for each change', async () => {
  const { gpu, blur, page, warnings } = setUp('enabled');
  page.loadDocument();

  gpu.status = 'disabled_software';
  blur.gpuChanged();
  blur.gpuChanged();
  expect([...page.rules.values()]).toEqual(NO_BLUR);

  gpu.status = 'enabled';
  blur.gpuChanged();
  await settled();
  expect(page.rules.size).toBe(0);
  expect(warnings).toEqual([]);
});
