const TRANSLATED_PAGE_SELECTOR = '.translated-ltr, .translated-rtl';

function sentenceAround(node: Node): Element | null {
  let element = node.parentElement;
  while (element !== null && getComputedStyle(element).display === 'inline') {
    element = element.parentElement;
  }
  return element;
}

export function installTranslatedPageTextGuard(): () => void {
  const page = document.documentElement;
  const { removeChild, insertBefore } = Node.prototype;
  const standIns = new WeakMap<Node, Node>();
  const appTexts = new WeakMap<Node, Text>();

  const replaceStandIns = (within: Element, replacementFor: (text: Text) => Text) => {
    const nodes = document.createTreeWalker(within, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    const replacements = new Map<Node, Text>();
    while (nodes.nextNode()) {
      const text = appTexts.get(nodes.currentNode);
      if (text) replacements.set(nodes.currentNode, replacementFor(text));
    }
    for (const [standIn, replacement] of replacements) {
      standIn.parentNode?.replaceChild(replacement, standIn);
    }
  };

  const askForNewTranslation = (changed: Node) => {
    const standIn = standIns.get(changed);
    const sentence = standIn && sentenceAround(standIn);
    if (!sentence) return;
    replaceStandIns(sentence, (text) => {
      const untranslated = new Text(text.data);
      standIns.set(text, untranslated);
      appTexts.set(untranslated, text);
      textSwaps.observe(untranslated, { characterData: true });
      return untranslated;
    });
  };

  const textSwaps = new MutationObserver((records) => {
    for (const { type, target, addedNodes, removedNodes, previousSibling } of records) {
      if (type === 'characterData') {
        const copied = appTexts.get(target);
        if (copied) copied.data = (target as Text).data;
        else askForNewTranslation(target);
      }
      for (const added of addedNodes) {
        const text = appTexts.get(added);
        if (text) standIns.set(text, added);
      }
      if (!(previousSibling instanceof Element) || previousSibling.nodeName !== 'FONT') continue;
      for (const removed of removedNodes) {
        if (!(removed instanceof Text)) continue;
        const text = appTexts.get(removed) ?? removed;
        standIns.set(text, previousSibling);
        if (!appTexts.has(previousSibling)) appTexts.set(previousSibling, text);
        textSwaps.observe(text, { characterData: true });
      }
    }
  });

  const shownIn = (parent: Node, child: Node): Node => {
    if (child.parentNode === parent) return child;
    const standIn = standIns.get(child);
    return standIn?.parentNode === parent ? standIn : child;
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
    replaceStandIns(page, (text) => text);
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
