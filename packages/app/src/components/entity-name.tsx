import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg } from '@lingui/core/macro';
import { renderLocalizedMessage, renderOnLocaleChange } from '@/lib/render-localized-message';

function displayedName(text: string, key?: string) {
  return (
    <bdi key={key} data-slot="entity-name" className="font-medium" translate="no">
      {text}
    </bdi>
  );
}

export function EntityName({ children }: { children: string }) {
  return displayedName(escapeNameForDisplay(children));
}

export function renderFilePath(path: string) {
  return (
    <code dir="ltr" translate="no" className="font-mono whitespace-break-spaces wrap-anywhere">
      {escapeNameForDisplay(path)}
    </code>
  );
}

export function renderEntityName(name: string) {
  return <EntityName>{name}</EntityName>;
}

function nameListParts(names: readonly string[], locale: string) {
  return new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).formatToParts(
    names.map(escapeNameForDisplay),
  );
}

function renderNameListParts(parts: ReturnType<typeof nameListParts>) {
  return (
    <>
      {parts.map(({ type, value }, index) =>
        type === 'element' ? displayedName(value, `${index}:${value}`) : value,
      )}
    </>
  );
}

export function renderEntityNameList(names: readonly string[], locale: string) {
  return renderNameListParts(nameListParts(names, locale));
}

export const SHORT_NAME_LIST_LENGTH = 3;

export function renderShortNameList(names: readonly string[]) {
  const listed = names.slice(0, SHORT_NAME_LIST_LENGTH);
  const shown = renderOnLocaleChange(({ i18n }) =>
    renderNameListParts(
      nameListParts([...listed, ''], i18n.locale).slice(0, 2 * listed.length - 1),
    ),
  );
  const more = names.length - listed.length;
  if (more === 0) return shown;
  return renderLocalizedMessage(msg({ message: '{shown} and {more} more' }), { shown, more });
}
