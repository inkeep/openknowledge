import { expect, test, vi } from 'vitest';
import { advertisedOutputJsonSchema, operationOutputJsonSchema } from '../../shared/open-output.ts';
import { requiredGeneratedTool } from './assemble.ts';
import { apiOperationsOf, chosenOpKind } from './operations.ts';
import { TOOL_TABLE } from './registry.ts';

vi.mock(import('../../shared/open-output.ts'), { spy: true });

const conversionsAtStartup = vi.mocked(operationOutputJsonSchema).mock.calls.length;

test('listing the operations builds no answer schema, and reading one builds that one once', () => {
  expect(chosenOpKind({ op: { kind: 'get' } })).toBe('get');
  expect(conversionsAtStartup).toBe(0);
  expect(operationOutputJsonSchema).not.toHaveBeenCalled();

  const brains = apiOperationsOf('brains');
  const create = brains.find(({ op }) => op === 'create');
  if (create === undefined) throw new Error('The brains tool has no create operation');
  expect(apiOperationsOf('brains')).toBe(brains);
  expect(operationOutputJsonSchema).not.toHaveBeenCalled();

  expect(create.output().properties).toHaveProperty('workspaceId');
  expect(create.output()).toBe(create.output());
  expect(operationOutputJsonSchema).toHaveBeenCalledTimes(1);
});

test('assembling the tools builds no answer schema, and only their first listing does', () => {
  const schemasBuilt = () => vi.mocked(operationOutputJsonSchema).mock.calls.length;
  const beforeAssembly = schemasBuilt();
  const tools = TOOL_TABLE.map(({ name }) => requiredGeneratedTool(name));
  expect(schemasBuilt()).toBe(beforeAssembly);

  const schemasBuiltAfterListing = () => {
    for (const { config } of tools) advertisedOutputJsonSchema(config.outputSchema);
    return schemasBuilt();
  };
  const first = schemasBuiltAfterListing();
  expect(first).toBeGreaterThan(beforeAssembly);
  expect(schemasBuiltAfterListing()).toBe(first);
});
