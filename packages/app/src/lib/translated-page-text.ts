const TRANSLATED_PAGE_SELECTOR = '.translated-ltr, .translated-rtl';

export function installTranslatedPageTextGuard(): () => void {
  const page = document.documentElement;
  const { removeChild, insertBefore } = Node.prototype;
  const translations = new WeakMap<Node, Node>();

  const textSwaps = new MutationObserver((records) => {
    for (const { removedNodes, previousSibling } of records) {
      if (previousSibling?.nodeName !== 'FONT') continue;
      for (const removed of removedNodes) {
        if (removed instanceof Text) translations.set(removed, previousSibling);
      }
    }
  });

  const shownIn = (parent: Node, child: Node): Node => {
    if (child.parentNode === parent) return child;
    const translation = translations.get(child);
    return translation?.parentNode === parent ? translation : child;
  };

  const startGuarding = () => {
    textSwaps.observe(page, { childList: true, subtree: true });
    Node.prototype.removeChild = function <T extends Node>(this: Node, child: T): T {
      removeChild.call(this, shownIn(this, child));
      return child;
    };
    Node.prototype.insertBefore = function <T extends Node>(
      this: Node,
      added: T,
      before: Node | null,
    ): T {
      insertBefore.call(this, added, before && shownIn(this, before));
      return added;
    };
  };

  const stopGuarding = () => {
    textSwaps.disconnect();
    Node.prototype.removeChild = removeChild;
    Node.prototype.insertBefore = insertBefore;
  };

  let guarding = false;
  const guardWhile = (translated: boolean) => {
    if (translated === guarding) return;
    guarding = translated;
    if (translated) startGuarding();
    else stopGuarding();
  };

  const followTranslation = () => guardWhile(page.matches(TRANSLATED_PAGE_SELECTOR));
  const translationMark = new MutationObserver(followTranslation);
  translationMark.observe(page, { attributes: true, attributeFilter: ['class'] });
  followTranslation();

  return () => {
    translationMark.disconnect();
    guardWhile(false);
  };
}
