import { CLOUD_BASE_URL } from '@inkeep/openknowledge-core/constants/product';
import { CopyValue } from '@/components/copy/CopyValue';
import { useSettingsRowDescriptionId } from './settings-action-row';

const URL_SCROLL_CLASS = [
  'scroll-fade-x block overflow-x-auto overflow-y-hidden whitespace-nowrap',
  '[--scroll-fade-mask:linear-gradient(to_right,transparent,black_var(--scroll-fade-s),black_calc(100%-var(--scroll-fade-e)),transparent)]',
  'outline-none',
  '[&::-webkit-scrollbar]:h-[3px] [&::-webkit-scrollbar-thumb]:rounded-full',
  '[&::-webkit-scrollbar-thumb]:bg-transparent [&::-webkit-scrollbar-track]:bg-transparent',
  'hover:[&::-webkit-scrollbar-thumb]:bg-muted-foreground/30',
  'focus-visible:[&::-webkit-scrollbar-thumb]:bg-muted-foreground/30',
  'dark:hover:[&::-webkit-scrollbar-thumb]:bg-muted-foreground/50',
  'dark:focus-visible:[&::-webkit-scrollbar-thumb]:bg-muted-foreground/50',
  'supports-[not_selector(::-webkit-scrollbar)]:[scrollbar-width:thin]',
].join(' ');

const URL_FOCUS_RING_CLASS =
  'block has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-ring';

export function SettingsUrlValue({
  path,
  copyLabel,
  origin = CLOUD_BASE_URL,
}: {
  readonly path: string;
  readonly copyLabel: string;
  readonly origin?: string;
}) {
  const describedBy = useSettingsRowDescriptionId();
  const name = path.replace(/^\//, '');
  const { host, protocol } = new URL(origin);
  return (
    <CopyValue
      text={`${origin}/${name}`}
      label={copyLabel}
      describedBy={describedBy}
      size="icon-sm"
    >
      <span className={URL_FOCUS_RING_CLASS}>
        <span
          dir="ltr"
          data-settings-url=""
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard-focusable scroll container: a long URL scrolls sideways, and Safari leaves overflow:auto elements out of the tab order.
          tabIndex={0}
          className={URL_SCROLL_CLASS}
        >
          <span className="sr-only" translate="no">
            {`${protocol}//`}
          </span>
          <bdi title={`${host}/${name}`} translate="no">
            <span className="text-muted-foreground">{host}/</span>
            <span>{name}</span>
          </bdi>
        </span>
      </span>
    </CopyValue>
  );
}
