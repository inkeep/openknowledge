export function isOffVercelCi(): boolean {
  return Boolean(process.env.CI) && !process.env.VERCEL;
}
