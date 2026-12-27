import { createFromSource } from 'fumadocs-core/search/server';
import { source } from '@/lib/source';
import { labelRanking } from './label-ranking';

export const GET = createFromSource(source, {
  language: 'english',
  plugins: [labelRanking],
}).GET;
