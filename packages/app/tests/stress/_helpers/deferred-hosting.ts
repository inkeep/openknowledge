import { expect, type Page } from '@playwright/test';
import { testDocumentPath } from './test-document-path.ts';

interface DeferredHostingGate {
  arm(paneId: string, documentPath: string): void;
  release(): void;
  snapshot(): {
    registered: string[];
    held: number;
    pending: number;
  };
}

interface DeferredHostingGateWindow extends Window {
  __deferredHostingGate?: DeferredHostingGate;
}

export async function installDeferredHostingGate(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const testWindow = window as DeferredHostingGateWindow;
    const NativeMessageChannel = window.MessageChannel;
    const onMessageSetter = Object.getOwnPropertyDescriptor(
      MessagePort.prototype,
      'onmessage',
    )?.set;
    if (onMessageSetter === undefined)
      throw new Error('MessagePort onmessage setter is unavailable');
    const setOnMessage = onMessageSetter;
    const registered: string[] = [];
    const pending: Array<() => void> = [];
    let shouldHold: (() => boolean) | undefined;
    let held = 0;
    testWindow.__deferredHostingGate = {
      arm(paneId, documentPath) {
        shouldHold = () =>
          document.querySelectorAll('[data-editor-activity-mount]').length === 2 &&
          document.querySelector(
            `[data-editor-activity-mount="${paneId}"] [data-ok-activity-host="${documentPath}"]`,
          ) !== null;
      },
      release() {
        shouldHold = undefined;
        for (const resume of pending.splice(0)) resume();
      },
      snapshot() {
        return {
          registered,
          held,
          pending: pending.length,
        };
      },
    };
    window.MessageChannel = class extends NativeMessageChannel {
      constructor() {
        super();
        const port = this.port1;
        let handler: MessagePort['onmessage'] = null;
        Object.defineProperty(port, 'onmessage', {
          configurable: true,
          get() {
            return handler;
          },
          set(next: MessagePort['onmessage']) {
            handler = next;
            if (next === null || !next.name.startsWith('performWorkUntilDeadline')) {
              setOnMessage.call(port, next);
              return;
            }
            registered.push(next.name);
            setOnMessage.call(port, (event: MessageEvent) => {
              const resume = () => next.call(port, event);
              if (shouldHold?.()) {
                held += 1;
                pending.push(resume);
              } else {
                resume();
              }
            });
          },
        });
      }
    };
  });
}

export async function armDeferredHostingGate(
  page: Page,
  paneId: string,
  documentPath: string,
): Promise<void> {
  const hostedPath = testDocumentPath(documentPath);
  await expect(
    page.locator(
      `[data-editor-activity-mount="${paneId}"] [data-ok-activity-host="${hostedPath}"]`,
    ),
    'the gate holds only while this pane shows this page',
  ).toBeAttached();
  await page.evaluate(
    ({ paneId, documentPath }) => {
      const testWindow = window as DeferredHostingGateWindow;
      if (testWindow.__deferredHostingGate === undefined)
        throw new Error('Deferred hosting gate is unavailable');
      testWindow.__deferredHostingGate.arm(paneId, documentPath);
    },
    { paneId, documentPath: hostedPath },
  );
}

export async function releaseDeferredHostingGate(page: Page): Promise<void> {
  await page.evaluate(() => {
    const testWindow = window as DeferredHostingGateWindow;
    if (testWindow.__deferredHostingGate === undefined)
      throw new Error('Deferred hosting gate is unavailable');
    testWindow.__deferredHostingGate.release();
  });
}

export async function deferredHostingSnapshot(page: Page) {
  return page.evaluate(() => {
    const testWindow = window as DeferredHostingGateWindow;
    if (testWindow.__deferredHostingGate === undefined)
      throw new Error('Deferred hosting gate is unavailable');
    return testWindow.__deferredHostingGate.snapshot();
  });
}
