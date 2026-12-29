export function pasteShopPrice(
  field: Element,
  html = '<p>29<sup>99 €</sup></p>',
  plain = '2999 €',
): void {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/html', html);
  clipboardData.setData('text/plain', plain);
  field.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
  );
}
