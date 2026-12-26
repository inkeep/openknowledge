import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { ReactNode, Ref } from 'react';
import { Badge } from '@/components/ui/base-badge';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace';
import { turnFailures } from '@/lib/acp/step-run-copy';
import type { EndedTurn, TurnOutcome } from '@/lib/acp/thread-event-model';
import { formatDuration } from '@/lib/time-display';
import { cn } from '@/lib/utils';

function useTurnEndText(turn: EndedTurn): string {
  const { t, i18n } = useLingui();
  const duration = formatDuration(turn.endedAt - turn.startedAt, i18n.locale);
  const text = {
    completed: t`Worked for ${duration}`,
    stopped: t`Interrupted after ${duration}`,
    failed: t`Failed after ${duration}`,
  } satisfies Record<TurnOutcome, string>;
  if (turn.outcome === 'stopped' && turn.unwatchedMs !== undefined) {
    const minutes = Math.round(turn.unwatchedMs / 60_000);
    return t`Stopped because this chat wasn't open in any window for ${plural(minutes, { one: '# minute', other: '# minutes' })}`;
  }
  return text[turn.outcome];
}

const TURN_STEPS_CLASS =
  'flex flex-col gap-4 text-foreground leading-[inherit] [&>[data-tool-call]+[data-tool-call]]:-mt-1';

export function TurnSteps({ children }: { children: ReactNode }) {
  return (
    <div className={TURN_STEPS_CLASS} data-testid="agent-thread-turn-steps">
      {children}
    </div>
  );
}

export function TurnEndLine({ turn }: { turn: EndedTurn }) {
  return (
    <p className="text-muted-foreground text-xs tabular-nums" data-testid="agent-thread-turn-end">
      {useTurnEndText(turn)}
    </p>
  );
}

export function TurnFold({
  turn,
  failed,
  open,
  onToggle,
  triggerRef,
  children,
}: {
  turn: EndedTurn;
  failed: number;
  open: boolean;
  onToggle: () => void;
  triggerRef: Ref<HTMLButtonElement>;
  children: ReactNode;
}) {
  const text = useTurnEndText(turn);
  const wraps = turn.unwatchedMs !== undefined;
  return (
    <Trace>
      <TraceCollapsible open={open} onOpenChange={onToggle}>
        <TraceCollapsibleTrigger
          ref={triggerRef}
          className="text-xs tabular-nums"
          data-testid="agent-thread-turn-end"
        >
          <TraceLine className={cn('text-xs', !wraps && 'shrink-0')}>
            <TraceTitle className={cn(wraps && 'whitespace-normal')}>{text}</TraceTitle>
          </TraceLine>
          {failed > 0 ? (
            <Badge
              variant="destructive"
              className={cn(
                'px-1.5 py-0 text-[10px]',
                wraps ? 'max-w-1/2 shrink-0' : 'min-w-0 shrink',
              )}
              data-testid="agent-thread-turn-end-failed"
            >
              <span className="truncate">{turnFailures(failed)}</span>
            </Badge>
          ) : null}
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className={TURN_STEPS_CLASS} data-testid="agent-thread-turn-steps">
          {children}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}
