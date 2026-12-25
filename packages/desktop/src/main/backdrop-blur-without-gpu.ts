const WITHOUT_BACKDROP_BLUR =
  '*, ::before, ::after, ::backdrop { backdrop-filter: none !important; }';

const ACCELERATED_STATUS = /^enabled/;

export interface StyledContents {
  isDestroyed(): boolean;
  insertCSS(css: string, options: { cssOrigin: 'user' }): Promise<string>;
  removeInsertedCSS(key: string): Promise<void>;
  on(event: 'dom-ready', listener: () => void): unknown;
  once(event: 'destroyed', listener: () => void): unknown;
}

export interface BackdropBlurWithoutGpuDeps {
  readonly gpuCompositing: () => string;
  readonly logger: { warn(fields: object, message: string): void };
}

export interface BackdropBlurWithoutGpu {
  watch(contents: StyledContents): void;
  gpuChanged(): void;
}

export function createBackdropBlurWithoutGpu(
  deps: BackdropBlurWithoutGpuDeps,
): BackdropBlurWithoutGpu {
  const insertedRules = new Map<StyledContents, Promise<string> | null>();

  const failedTo = (action: 'insert' | 'remove') => (err: unknown) => {
    deps.logger.warn(
      { event: 'backdrop-blur-without-gpu.failed', action, err },
      'could not change the backdrop blur of a window',
    );
  };

  const apply = (contents: StyledContents): void => {
    if (contents.isDestroyed()) return;
    const inserted = insertedRules.get(contents) ?? null;
    const accelerated = ACCELERATED_STATUS.test(deps.gpuCompositing());
    if (accelerated && inserted !== null) {
      insertedRules.set(contents, null);
      inserted.then((key) => contents.removeInsertedCSS(key)).catch(failedTo('remove'));
    }
    if (!accelerated && inserted === null) {
      const inserting = contents.insertCSS(WITHOUT_BACKDROP_BLUR, { cssOrigin: 'user' });
      insertedRules.set(contents, inserting);
      inserting.catch(failedTo('insert'));
    }
  };

  return {
    watch(contents) {
      contents.on('dom-ready', () => {
        insertedRules.set(contents, null);
        apply(contents);
      });
      contents.once('destroyed', () => {
        insertedRules.delete(contents);
      });
    },
    gpuChanged() {
      for (const contents of insertedRules.keys()) apply(contents);
    },
  };
}
