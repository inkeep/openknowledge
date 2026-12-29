import { posix } from 'node:path';
import { declares, type ReadDeclaration } from './read-declarations-match.ts';

const NAMESPACED_INPUT = /^([a-z][a-z0-9-]*):/;
const STDIN_INPUT = '<stdin>';
const PACKAGE_WIDE_INPUTS = new Set(['package.json', 'tsconfig.json']);

export function undeclaredBundleInputs(
  inputs: readonly string[],
  declaration: ReadDeclaration,
  {
    packageDir,
    judgedDir = packageDir,
    inputsFromPackage = false,
    inertNamespaces = [],
  }: {
    readonly packageDir: string;
    readonly judgedDir?: string;
    readonly inputsFromPackage?: boolean;
    readonly inertNamespaces?: readonly string[];
  },
): string[] {
  if (posix.relative(judgedDir, packageDir).startsWith('..'))
    throw new Error(`${judgedDir} does not hold ${packageDir}, so this check would judge no input`);
  return inputs.filter((input) => {
    if (input === STDIN_INPUT) return false;
    const namespace = NAMESPACED_INPUT.exec(input)?.[1];
    if (namespace !== undefined) return !inertNamespaces.includes(namespace);
    const fromRoot = inputsFromPackage ? posix.join(packageDir, input) : posix.normalize(input);
    const within = posix.relative(judgedDir, fromRoot);
    if (within.startsWith('../') || within.startsWith('node_modules/')) return false;
    if (PACKAGE_WIDE_INPUTS.has(posix.relative(packageDir, fromRoot))) return false;
    return !declares(declaration, fromRoot);
  });
}
