# Declaring test inputs (`ROUND_READS` and `READ_SCOPE`)

Declare each repository read whose path the code doesn't write out, so a change to an input selects the tests that read it. A test that calls `namedNotOpened(import.meta)` also declares each file that it opens by a written path, except through `new URL(…, import.meta.url)` or `require`. Use `ROUND_READS` for a single guard or `READ_SCOPE` for tests sharing inputs in one package. [Observed-read checking](#observed-read-checking) covers only some reads.

## Per-test read declarations (`ROUND_READS`)

Use `<stem>.reads.ts` or `<stem>.reads.mjs` beside the test. The runtime lookup matches a sibling stem followed by a dot in the test name, then checks `test`. For example, `my-guard.reads.ts` can describe `my-guard.test.ts`. Name the sibling `<stem>.private.reads.*` for a `.private.` test so the public tree omits both. Export `ROUND_READS`.

```ts
export const ROUND_READS = {
  test: './my-guard.test.ts',
  reads: 'what this guard reads',
  include: ['packages/example/src/**', 'scripts/helper-loaded-by-path.mjs'],
  exclude: ['packages/example/src/**/*.test.ts'],
  roots: ['scripts/helper-loaded-by-path.mjs'],
};
```

- **`test`** (required): path to the guard test, relative to the declaration module and starting with `./` or `../`.
- **`reads`** (required): non-empty summary of what the guard reads.
- **`include` / `exclude`**: globs relative to the OpenKnowledge workspace root. A declaration with no `roots` needs at least one `include` glob. List each file under `scripts/` here by its exact path, one in `roots` too. A script that no declaration, import, build that a test requires or same-name test names starts every suite that a pull request can run, and a wildcard or a `roots` entry doesn't name it. For a script folder that you list from disk, add `scripts/<folder>/**` too, so that a deleted file still starts the test.
- **`roots`**: workspace-root-relative globs for modules loaded by path, including spawned scripts and `createRequire` targets. They add what the module imports. Use `include` for scanned directories. Imports from matched code and JSON files follow the nearest `tsconfig.json`’s `paths`. A shell or Python script covers only itself, so declare the files it reads separately.

A declaration is all you write, unless it reads a file itself. Then read that file in a getter, because `module-graph.test.mjs` loads every script of `scripts/` and `.github/scripts/`, and name it in the declaration of the check itself too (`scripts/run-agent-gates.declared-reads.*`, which the public tree omits). That check fails when an `include` or `roots` glob matches no file, or when a change that once missed its test would miss it again.

**Authoring rules:**

- **Reuse scan roots:** a guard that walks directories should import its scan roots from its `.reads.*` module so what it scans and what it declares stay one value.
- **Watch what loads:** a test that judges what a module loads or what a bundle holds, not what the code does, names that entry under `roots`, because an import it forbids need not touch any name it uses. The closure doesn't follow package names, so list the sources of each package the entry reaches that way under `include`.
- **Glob syntax** ([`./read-declarations-match.ts`](./read-declarations-match.ts)): exact paths, `*`, `?`, `**`, and non-nested `{a,b}` brace alternation. Do not use negated globs, leading `/`, or `.` / `..` segments.
- **Erasable syntax:** declaration modules are loaded through Node's type stripping, so keep them to erasable TypeScript syntax and explicit import extensions.

**Worked example:** [`./shared-worker-timers.reads.mjs`](./shared-worker-timers.reads.mjs) declares both `roots` (shared timer setups and test-support helpers loaded by path) and `include` (`package.json`, `tsconfig.json`) for `./shared-worker-timers.test.ts`.

## Bundle guards

For an esbuild guard, declare the sources of every package the bundle holds in `include` and omit test-only files with `exclude`. A guard of its size needs them too: a longer constant that nothing uses can stay in the bundle. Assert that [`undeclaredBundleInputs`](./bundle-read-declaration.test-helper.ts) returns no missing inputs.

A guard that only builds a Worker passes when the Worker can't start. So beside such a guard, one test that starts the Worker declares the same `include` and `exclude`.

A Worker that loads parts only on first use can start and still hold a part that its runtime refuses to load. The guard of such a Worker also expects `partsThatCannotLoad` to find none. Keep that check, because tests are chosen by name and no name leads to such a break.

- Use exact paths or `<dir>/**`. Only `exclude` also accepts `<dir>/**/*<suffix>`. Unsupported globs throw.
- Set `judgedDir: 'packages'`. Without it, the helper judges only the files of `packageDir`.
- The helper ignores paths outside `judgedDir`, `node_modules/`, `<stdin>` and the `package.json` and `tsconfig.json` of `packageDir`. Namespaced inputs count as undeclared unless their namespace is listed in `inertNamespaces`.
- Set `inputsFromPackage: true` when `absWorkingDir` is the package directory. Otherwise the helper treats package-relative paths as workspace-relative and can skip every input.

## Package read scopes (`READ_SCOPE`)

Export `READ_SCOPE` from `<name>.read-scope.ts` or `<name>.read-scope.mjs` in the package it covers. [`read-scopes.ts`](./read-scopes.ts) validates the declaration.

```ts
export const READ_SCOPE = {
  within: 'packages/example',
  tests: ['src/**/*.test.ts'],
  except: ['src/other.test.ts'],
  reads: 'the fixture files these tests read',
  include: ['packages/example/fixtures/**'],
  exclude: ['packages/example/fixtures/README.md'],
};
```

- **`within`** (required): workspace-root-relative package directory (no leading `/`, `.`, or `..`). The scope module itself must lie under `within/`.
- **`tests`** (required) and **`except`** (optional): globs relative to the scope module's directory matching the covered tests.
- **`reads`** (required): non-empty summary of what the covered tests read.
- **`include`** (required, may be empty) and **`exclude`** (optional): globs relative to the workspace root, all under `within/`.
- **`via`** (optional) is a nonempty list of exact workspace-root-relative paths under `within/`. Each must name an existing source module. Globs are invalid.

The scope selects tests when the scope module changes or an input matches after exclusions, including an output [generated from a changed file](./generated-files.ts).

- **Without `via`**, every matching test is selected. Its observed reads under `within/` outside `node_modules` must be covered by its own declaration (including derived `roots` reads) or any applicable bounding scope, after exclusions. The test itself and its declaration and bounding scope modules are exempt. Also register git-ignored generated inputs in `GENERATED_FILES` in [`generated-files.ts`](./generated-files.ts), or list the test in `except`.
- **With `via`**, only matching tests that load a listed module are selected. This scope adds no runtime read bound. It cannot cover consumers outside the package’s own tests, such as Playwright specs or tests in another package.

**Worked example:** [`../packages/sqlite-storage/shipped-local-search.read-scope.ts`](../packages/sqlite-storage/shipped-local-search.read-scope.ts) is a bounding scope declaring the shipped local-search migration journal and SQL files read by three SQLite storage tests.

## Observed-read checking

In a plain public checkout the remaining modules are importable but automatic checking is off. [`read-declarations-lookup.ts`](./read-declarations-lookup.ts) ignores candidates when its tree probe finds no upstream-only files.

Where observed-read checking is enabled:

- Every Node Vitest project loads [`./read-declarations.ts`](./read-declarations.ts) as a setup file. By default, `withSharedWorkers` in [`./vitest.base.ts`](./vitest.base.ts) isolates tests that have a matching declaration or bounding scope into their own workers so reads are charged to the test that makes them. The app's integration suite sets `freshModules` instead: its files share workers, but each file loads our modules anew, so a read is still charged to the test that makes it. Node's own module cache outlives that, so a test keeps a worker of its own when it, or a helper it imports directly, uses `require` or `createRequire`.
- A checked test can fail on an observed undeclared read whenever it runs, including on a pull request. The observer ([`./read-declarations-observer.ts`](./read-declarations-observer.ts)) records `node:fs`, `fs.promises`, and Node module-loader reads made by the test process and child Node processes it spawns.
- **Observer blind spots authors must still declare explicitly:** reads in the Vitest main process (including global setup), modules loaded through Vitest's module runner via computed `import()`, reads by non-Node tools (`git`, `bash`, `python3`) or native addons, worker threads or child processes that do not inherit the observer's environment variables, metadata-only calls (`stat`, `access`, `exists`, `realpath`, directory listings and directory membership), and module-resolution reads such as `package.json`.
