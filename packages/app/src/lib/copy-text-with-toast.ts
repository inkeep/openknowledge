import { t } from '@lingui/core/macro';
import { scheduleClipboardWrite } from '@/lib/share/clipboard-adapter';
import { toast } from '@/lib/toast';

export function copyTextWithToast(
  text: string,
  copied: string,
  failed: string,
  { showText = true }: { readonly showText?: boolean } = {},
): void {
  void scheduleClipboardWrite(text).then(
    () => {
      toast.show({
        title: copied,
        tone: 'success',
        description: showText ? text : undefined,
      });
    },
    (error: unknown) => {
      console.warn('[copyTextWithToast] clipboard write failed:', error);
      toast.show({ title: failed, tone: 'error' });
    },
  );
}

export function copyLinkWithToast(link: string | (() => string | Promise<string>)): void {
  const copy = (text: string) => copyTextWithToast(text, t`Link copied`, t`Couldn't copy the link`);
  const refuse = (error: unknown) => {
    console.warn('[copyLinkWithToast] no link to copy:', error);
    toast.show({ title: t`Couldn't copy the link`, tone: 'error' });
  };
  try {
    const text = typeof link === 'function' ? link() : link;
    if (typeof text === 'string') copy(text);
    else void text.then(copy, refuse);
  } catch (error) {
    refuse(error);
  }
}

export function copyFullPathWithToast(path: string): void {
  copyTextWithToast(path, t`Full path copied`, t`Couldn't copy the full path`);
}

export function copyRelativePathWithToast(path: string): void {
  copyTextWithToast(path, t`Relative path copied`, t`Couldn't copy the relative path`);
}
