import { sessionItem } from '@/lib/browser-storage/web-storage';
import { brainStorageScope } from '@/lib/storage-scope';

export const ADD_TO_CLOUD_RESUME_BASE = 'ok-add-to-cloud-resume-v1';

function resumeNote() {
  const scope = brainStorageScope();
  return scope === undefined ? undefined : sessionItem(ADD_TO_CLOUD_RESUME_BASE, scope);
}

export function noteAddToCloudResume(): void {
  resumeNote()?.write('signing-in');
}

export function forgetAddToCloudResume(): void {
  resumeNote()?.remove();
}

export function takeAddToCloudResume(): boolean {
  const note = resumeNote();
  if (note === undefined || note.read() === null) return false;
  note.remove();
  return true;
}
