import 'katex/dist/katex.min.css';
import katex from 'katex';

export function MathPreview({ formula, display = true }: { formula: string; display?: boolean }) {
  let html: string;
  try {
    html = katex.renderToString(formula, {
      displayMode: display,
      throwOnError: false,
      output: 'html',
    });
  } catch (error) {
    return (
      <div className="text-fd-foreground">
        <span style={{ color: 'tomato' }}>
          {error instanceof Error ? error.message : 'Failed to render'}
        </span>
      </div>
    );
  }

  // oxlint-disable-next-line react/no-danger -- katex output is trusted
  return <div className="text-fd-foreground" dangerouslySetInnerHTML={{ __html: html }} />;
}
