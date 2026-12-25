import { describe, expect, test } from 'vitest';
import { recallComponentStack, rememberComponentStack } from './component-stack-registry';

describe('component-stack-registry', () => {
  test('recalls the stack of the error it was recorded against, so a nested boundary cannot leak into an outer one', () => {
    const inner = new Error('inner');
    const outer = new Error('outer');
    rememberComponentStack(inner, '    at DocumentBoundary');
    rememberComponentStack(outer, '    at AppBoundary');

    expect(recallComponentStack(inner)).toBe('    at DocumentBoundary');
    expect(recallComponentStack(outer)).toBe('    at AppBoundary');
  });

  test('ignores primitives, which cannot key the registry', () => {
    rememberComponentStack('a thrown string', '    at Editor');

    expect(recallComponentStack('a thrown string')).toBeUndefined();
    expect(recallComponentStack(null)).toBeUndefined();
    expect(recallComponentStack(undefined)).toBeUndefined();
  });

  test('ignores absent and blank stacks so the report omits the section entirely', () => {
    const missing = new Error('missing');
    const blank = new Error('blank');
    const nulled = new Error('nulled');
    rememberComponentStack(missing, undefined);
    rememberComponentStack(blank, '   \n  ');
    rememberComponentStack(nulled, null);

    expect(recallComponentStack(missing)).toBeUndefined();
    expect(recallComponentStack(blank)).toBeUndefined();
    expect(recallComponentStack(nulled)).toBeUndefined();
  });
});
