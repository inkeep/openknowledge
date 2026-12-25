import type { BrowserCommand, BrowserCommandContext } from 'vitest/node';

declare module 'vitest/browser' {
  interface BrowserCommands {
    endPageOverrides: () => Promise<void>;
  }
}

interface OwnDevToolsSession {
  readonly __ensureCDPHandler?: () => Promise<{
    readonly session: {
      send(method: 'Emulation.setEmulatedMedia', media: object): Promise<unknown>;
      detach(): Promise<void>;
    };
  }>;
}

const SET_UNTIL_THE_SESSION_ENDS = { name: 'color-gamut', value: 'rec2020' };

export const endPageOverrides: BrowserCommand<[]> = async (context) => {
  const { __ensureCDPHandler: ownSession } = context as BrowserCommandContext & OwnDevToolsSession;
  if (ownSession === undefined)
    throw new Error(
      'This version of Vitest has no __ensureCDPHandler, so what a test file sets through cdp() would stay on for the next test file in the page. End the session behind cdp() another way in tests/foundation/browser-page-overrides.ts.',
    );
  const { session } = await ownSession();
  await session.send('Emulation.setEmulatedMedia', { features: [SET_UNTIL_THE_SESSION_ENDS] });
  await session.detach();
  await context.page
    .waitForFunction(
      ({ name, value }) => !matchMedia(`(${name}: ${value})`).matches,
      SET_UNTIL_THE_SESSION_ENDS,
      { polling: 50, timeout: context.project.config.hookTimeout / 2 },
    )
    .catch((cause: unknown) => {
      if (cause instanceof Error && cause.name !== 'TimeoutError') throw cause;
      throw new Error(
        'The session behind cdp() did not end, so what this test file set through it would stay on for the next test file in the page. End it another way in tests/foundation/browser-page-overrides.ts.',
        { cause },
      );
    });
};
