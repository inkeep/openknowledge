import { type ReactNode, useEffect, useRef } from 'react';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
import { cn } from '@/lib/utils';
import { subscribeToMorphClock } from './working-avatar-driver';
import {
  buildMorphedPath,
  EYE,
  MORPH_CYCLE_SECONDS,
  MORPH_SOURCE,
  morphFrameAt,
  POSE_SEQUENCE,
  RESTING_PATH,
  STROKE_WIDTH,
} from './working-avatar-shapes';

const MARK_SIZE = 20;

interface WorkingAvatarProps {
  status: string;
  statusVerbatim?: boolean;
  detail?: string;
  className?: string;
  testId?: string;
  children?: ReactNode;
}

export function WorkingAvatar({
  status,
  statusVerbatim,
  detail,
  className,
  testId,
  children,
}: WorkingAvatarProps) {
  const skinRef = useRef<SVGPathElement>(null);
  const eyesRef = useRef<SVGGElement>(null);
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    const skin = skinRef.current;
    if (skin === null) return;
    if (reducedMotion) {
      skin.setAttribute('d', RESTING_PATH);
      eyesRef.current?.removeAttribute('transform');
      return;
    }

    let lastEyeOffset = Number.NaN;
    let lastPath = '';

    return subscribeToMorphClock((elapsed) => {
      const { from, to, t } = morphFrameAt(
        elapsed,
        POSE_SEQUENCE.length,
        MORPH_CYCLE_SECONDS,
        true,
      );
      const a = MORPH_SOURCE.numbers[from];
      const b = MORPH_SOURCE.numbers[to];
      const values = a.map((n, i) => n + (b[i] - n) * t);
      const path = buildMorphedPath(MORPH_SOURCE.fragments, values);
      if (path !== lastPath) {
        lastPath = path;
        skin.setAttribute('d', path);
      }

      const eyes = eyesRef.current;
      if (eyes === null) return;
      const fromOffset = POSE_SEQUENCE[from].eyeOffsetY;
      const toOffset = POSE_SEQUENCE[to].eyeOffsetY;
      const dy = fromOffset + (toOffset - fromOffset) * t;
      if (dy === lastEyeOffset) return;
      lastEyeOffset = dy;
      eyes.setAttribute('transform', `translate(0 ${dy.toFixed(2)})`);
    });
  }, [reducedMotion]);

  return (
    <div className={cn('ok-working-enter flex items-center gap-2', className)} data-testid={testId}>
      <span className="grid shrink-0 place-items-center text-muted-foreground/80">
        <svg
          width={MARK_SIZE}
          height={MARK_SIZE}
          viewBox="0 0 30 30"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
          className="ok-working-pop ok-working-squint block shrink-0 overflow-visible"
        >
          <g className="ok-working-group">
            <path
              ref={skinRef}
              d={RESTING_PATH}
              fill="none"
              stroke="currentColor"
              strokeWidth={STROKE_WIDTH}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
            <g ref={eyesRef}>
              <ellipse
                className="ok-working-eye"
                cx={EYE.leftCx}
                cy={EYE.cy}
                rx={EYE.rx}
                ry={EYE.ry}
                fill="currentColor"
              />
              <ellipse
                className="ok-working-eye"
                cx={EYE.rightCx}
                cy={EYE.cy}
                rx={EYE.rx}
                ry={EYE.ry}
                fill="currentColor"
              />
            </g>
          </g>
        </svg>
      </span>
      <span
        key={detail === undefined ? status : `${status}\n${detail}`}
        className="ok-working-status flex min-w-0 items-baseline gap-1.5 text-sm"
      >
        <bdi
          translate={statusVerbatim ? 'no' : undefined}
          className="shimmer shimmer-color-foreground min-w-0 max-w-max flex-1 truncate text-muted-foreground"
        >
          {status}
        </bdi>
        {detail === undefined ? null : (
          <bdi translate="no" className="min-w-0 max-w-max flex-1 truncate text-muted-foreground">
            {detail}
          </bdi>
        )}
      </span>
      {children}
    </div>
  );
}
