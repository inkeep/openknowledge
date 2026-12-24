export function openFilePicker({
  multiple,
  onFiles,
}: {
  multiple: boolean;
  onFiles: (files: readonly File[]) => Promise<void> | void;
}): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = multiple;
  input.hidden = true;
  input.addEventListener(
    'change',
    () => {
      const files = Array.from(input.files ?? []);
      input.remove();
      if (files.length > 0) void onFiles(files);
    },
    { once: true },
  );
  input.addEventListener('cancel', () => input.remove(), { once: true });
  document.body.append(input);
  input.click();
}
