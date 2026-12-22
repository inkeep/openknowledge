interface ScreenshotPage {
  evaluate(decode: (base64: string) => Promise<number[]>, base64: string): Promise<number[]>;
}

export async function screenshotBrightness(page: ScreenshotPage, png: Buffer): Promise<number[]> {
  return await page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), {
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none',
    });
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', {
      willReadFrequently: true,
    });
    if (!context) throw new Error('Could not create an image decoding context');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const brightness: number[] = [];
    for (let offset = 0; offset < data.length; offset += 4) {
      brightness.push(
        ((data[offset] ?? 0) + (data[offset + 1] ?? 0) + (data[offset + 2] ?? 0)) / 3,
      );
    }
    return brightness;
  }, png.toString('base64'));
}
