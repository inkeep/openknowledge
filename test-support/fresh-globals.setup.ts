const resetGlobals = Symbol.for('ok.test.resetGlobals');
const worker = process as NodeJS.Process & { [resetGlobals]?: () => void };

function belongsToTheRunner(key: PropertyKey): boolean {
  return (
    String(key).startsWith('__vitest') ||
    key === resetGlobals ||
    key === Symbol.for('ok.test.readDeclarations.observerInstalled')
  );
}

function removeNew(owner: object, known: ReadonlySet<PropertyKey>): void {
  for (const key of Reflect.ownKeys(owner)) {
    if (!known.has(key) && !belongsToTheRunner(key)) Reflect.deleteProperty(owner, key);
  }
}

if (!worker[resetGlobals]) {
  const globals: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(globalThis);
  const globalKeys = new Set(Reflect.ownKeys(globals));
  const processKeys = new Set(Reflect.ownKeys(process));
  worker[resetGlobals] = () => {
    removeNew(globalThis, globalKeys);
    removeNew(process, processKeys);
    for (const key of globalKeys) {
      if (!belongsToTheRunner(key)) Object.defineProperty(globalThis, key, globals[key]);
    }
  };
}
