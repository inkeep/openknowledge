import { AsyncLocalStorage } from 'node:async_hooks';
import type { ErrorName } from '@inkeep/openknowledge-core/public-api';
import type {
  McpServer,
  ServerContext,
  ToolAnnotations,
  ToolCallback,
} from '@modelcontextprotocol/server';
import type { z } from 'zod';
import {
  type OperationAttributes,
  operationCategory,
  traceOperation,
} from '../../../operation-tracing.ts';
import { toolResult } from './tool-result.ts';

export { failureMessage, toolResult } from './tool-result.ts';

import { toolActionRefusal, toolBrainRefusal } from './run.ts';
import type { brainArg, ToolError } from './schemas.ts';

export type TitledToolAnnotations = ToolAnnotations & { readonly title: string };

export type BrainMcpServer = McpServer;
export type ToolRequestExtra = ServerContext;
export type ToolInputShape = Record<string, z.ZodType>;

export function refused(code: ErrorName, message: string, retryable = false): { error: ToolError } {
  return { error: { code, message, retryable } };
}

const UNSUPPORTED_ROUTE: Readonly<Record<string, string>> = {
  upload: 'This brain stores no uploaded files, so there is no other route to add one.',
  read_asset:
    "Open the file in the brain's folder on this computer, which `brains get` names. Over MCP, `exec` with `cat` also shows small images.",
};

export function unsupportedTool(tool: string): ToolError {
  return {
    code: 'unsupported-brain',
    message: `\`${tool}\` is not available for this brain, so nothing ran. ${UNSUPPORTED_ROUTE[tool] ?? 'Its other tools still work; use `exec` to read and change its files.'}`,
    retryable: false,
  };
}

interface ToolCallSpan {
  set(values: OperationAttributes): void;
}

const toolCallSpans = new AsyncLocalStorage<ToolCallSpan>();

export function setToolCallAttributes(values: OperationAttributes): void {
  toolCallSpans.getStore()?.set(values);
}

export function traceToolCall<Result extends object>(
  name: string,
  run: (span: ToolCallSpan) => Promise<Result>,
): Promise<Result> {
  return traceOperation(
    'mcp.tool',
    { tool: operationCategory('tool', name) ?? 'other' },
    async (span) => {
      const result = await toolCallSpans.run(span, () => run(span));
      if ('isError' in result && result.isError === true) span.set({ outcome: 'refused' });
      return result;
    },
  );
}

export function registerBrainTool<
  InputShape extends ToolInputShape & { readonly brain: typeof brainArg },
  OutputShape extends ToolInputShape,
  Result extends { readonly error?: ToolError },
>(
  server: BrainMcpServer,
  name: string,
  config: {
    readonly description: string;
    readonly inputSchema: z.ZodObject<InputShape>;
    readonly outputSchema: z.ZodObject<OutputShape>;
    readonly annotations: TitledToolAnnotations;
  },
  run: (
    args: z.infer<z.ZodObject<InputShape>>,
    extra: ToolRequestExtra | undefined,
  ) => Promise<Result>,
  onThrow: (error: unknown) => Result,
): void {
  const callback = async (args: z.infer<z.ZodObject<InputShape>>, extra: ToolRequestExtra) => {
    const refusal = await toolBrainRefusal(extra, (args as { readonly brain?: string }).brain);
    if (refusal) return toolResult({ error: refusal });
    try {
      return toolResult(await run(args, extra));
    } catch (error) {
      const action = toolActionRefusal(extra, error);
      return action ? toolResult({ error: action }) : toolResult(onThrow(error));
    }
  };
  server.registerTool(
    name,
    {
      description: config.description,
      inputSchema: config.inputSchema,
      outputSchema: config.outputSchema,
      annotations: config.annotations,
    },
    callback as ToolCallback<z.ZodObject<InputShape>>,
  );
}
