import type {
  CloudCloseBlocked,
  CloudCloseDecision,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { useShownBrain } from '@/lib/brain-scope';
import { askToLeave } from '@/lib/leave-requests';
import { holdsUnwrittenFile } from '@/lib/local-single-file-host';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { type HeldNavigation, watchHeldNavigation } from './held-navigation';

type CloseBridge = Pick<OkDesktopBridge['cloud'], 'decideClose' | 'onCloseBlocked'>;

interface Asked {
  readonly question: CloudCloseBlocked;
  readonly open: boolean;
  readonly fileUnwritten: boolean;
}

export function CloudCloseBlockedDialog({ cloud }: { cloud: CloseBridge }) {
  const { t } = useLingui();
  const [asked, setAsked] = useState<Asked | null>(null);
  const heldNavigation = useRef<HeldNavigation | null>(null);

  useEffect(
    () =>
      cloud.onCloseBlocked((question) =>
        setAsked({ question, open: true, fileUnwritten: holdsUnwrittenFile() }),
      ),
    [cloud],
  );

  useEffect(() => {
    const watch = watchHeldNavigation(window);
    heldNavigation.current = watch;
    return watch.dispose;
  }, []);

  const decide = (question: CloudCloseBlocked, choice: CloudCloseDecision) => {
    const pageReplays = question.trigger === 'navigate' && question.replayedBy === 'page';
    const replay = pageReplays ? (heldNavigation.current?.heldReplay() ?? null) : null;
    const decision: CloudCloseDecision = pageReplays && replay === null ? 'stay' : choice;
    setAsked((current) => ({
      question,
      open: false,
      fileUnwritten: current?.fileUnwritten === true,
    }));
    void cloud.decideClose({ decision }).then(
      (result) => {
        if (!result.ok) {
          console.warn('[cloud-close] main did not take the decision:', result.reason);
          return;
        }
        if (decision === 'leave') replay?.();
      },
      (error: unknown) => {
        console.warn('[cloud-close] the decision did not reach main:', error);
      },
    );
  };

  const shown = useShownBrain();
  const unfinished =
    asked?.fileUnwritten === true && shown?.kind === 'lone-file'
      ? renderLocalizedMessage(
          msg({
            message:
              "{file} couldn't be saved. Copy the page before you leave, or you may lose your last edits.",
          }),
          { file: renderEntityName(shown.fileName) },
        )
      : t`Uploads, comments, new pages or a bug report in this window aren't finished. Leaving now may interrupt them.`;
  const leaving = asked?.open === true && asked.question.trigger === 'navigate';
  const askToLeavePage = useEffectEvent((question: CloudCloseBlocked) =>
    askToLeave({
      title: t`Leave this page?`,
      description: unfinished,
      stay: { label: t`Stay`, run: () => decide(question, 'stay') },
      leave: { label: t`Leave anyway`, destructive: true, run: () => decide(question, 'leave') },
    }),
  );
  useEffect(() => {
    if (!leaving || asked === null) return;
    return askToLeavePage(asked.question);
  }, [leaving, asked]);

  if (asked === null) return null;
  const { question } = asked;

  return (
    <AlertDialog
      open={asked.open && question.trigger !== 'navigate'}
      onOpenChange={(open) => {
        if (!open) decide(question, 'stay');
      }}
    >
      <AlertDialogContent data-testid="cloud-close-blocked" data-trigger={question.trigger}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {question.trigger === 'quit' ? t`Quit OpenKnowledge?` : t`Close this window?`}
          </AlertDialogTitle>
          <AlertDialogDescription className="wrap-break-word">{unfinished}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t`Stay`}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => decide(question, 'leave')}>
            {t`Leave anyway`}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
