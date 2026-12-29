import { readHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { computeBodyStats } from './document-stats';

export type PageTextQuestion = {
  readonly wants: 'stats' | 'headings';
  readonly source: string;
};

self.onmessage = ({ data: { wants, source } }: MessageEvent<PageTextQuestion>) => {
  self.postMessage(wants === 'stats' ? computeBodyStats(source) : readHeadings(source));
};
