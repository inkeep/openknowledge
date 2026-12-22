import type { DiffJob, DiffReply, WorkerMessage } from '@/lib/diff-presentation/protocol';
import { computeRenderedDiff } from '@/test-utils/rendered-diff.test-helper';
import { SourceDiffWorker } from '@/test-utils/source-diff-worker.test-helper';

export class InThreadDiffWorker extends SourceDiffWorker {
  override postMessage(job: DiffJob) {
    if (job.mode === 'source') {
      super.postMessage(job);
      return;
    }
    queueMicrotask(() => {
      const diff = computeRenderedDiff(job.before, job.after);
      if (!diff.ok) throw new Error('Unexpected Rendered fixture failure');
      const reply: DiffReply = {
        mode: 'rendered',
        ok: true,
        beforeDoc: diff.beforeDoc.toJSON(),
        afterDoc: diff.afterDoc.toJSON(),
        changes: diff.changes,
        markChanges: diff.markChanges,
        stat: null,
      };
      this.onmessage?.({ data: reply } as MessageEvent<WorkerMessage>);
    });
  }
}
