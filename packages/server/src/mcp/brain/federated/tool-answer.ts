import { publishedToolAdvisories } from '../../../advisory-spelling.ts';
import { currentNamesAnswer } from '../shared/previous-names.ts';
import { mapAnswerTextHead } from '../shared/tool-result.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalAnswerText(tool: string, text: string): string {
  return mapAnswerTextHead(text, (head) => publishedToolAdvisories(tool, head));
}

function canonicalAnswer(tool: string, result: unknown): unknown {
  if (!isRecord(result)) return result;
  const structuredContent = publishedToolAdvisories(tool, result.structuredContent);
  const originalContent = result.content;
  const content = Array.isArray(originalContent)
    ? originalContent.map((block: unknown) =>
        isRecord(block) && block.type === 'text' && typeof block.text === 'string'
          ? { ...block, text: canonicalAnswerText(tool, block.text) }
          : block,
      )
    : originalContent;
  if (structuredContent === result.structuredContent && content === originalContent) return result;
  return {
    ...result,
    ...(structuredContent === result.structuredContent ? {} : { structuredContent }),
    ...(content === originalContent ? {} : { content }),
  };
}

export function forwardedAnswer(tool: string, result: Record<string, unknown>): unknown {
  return currentNamesAnswer(
    canonicalAnswer(
      tool,
      Object.fromEntries(
        Object.entries(result).filter(([key]) => key !== '_meta' && key !== 'resultType'),
      ),
    ),
  );
}
