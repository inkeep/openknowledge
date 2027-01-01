export const pdfPrintPictures = new WeakMap<Element, () => Promise<HTMLCanvasElement>>();
export const lightDrawings = new WeakMap<Element, () => Promise<Element | null>>();
