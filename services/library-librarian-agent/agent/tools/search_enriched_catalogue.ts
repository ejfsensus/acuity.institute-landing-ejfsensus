import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { fetchLibraryJson } from '../lib/api.js';

export default defineTool({
  description:
    'First choice for finding Library editions by keyword, author, topic or format. Searches SQLite metadata, including descriptions, tags, audio and dates. Returns edition links.',
  inputSchema: z.object({
    query: z.string().max(240).describe('All terms must match. Use a title or 1–3 distinctive keywords in the source language. Use an empty string for filters alone.'),
    collection: z.string().max(100).optional(),
    period: z.string().max(100).optional(),
    tradition: z.string().max(100).optional(),
    kind: z.enum(['book', 'presentation']).optional(),
    language: z.string().max(80).optional(),
    format: z.enum(['pdf', 'epub', 'markdown', 'text', 'pptx']).optional(),
    has_audio: z.boolean().optional(),
    limit: z.number().int().min(1).max(12).optional(),
  }),
  async execute(input) {
    const qs = new URLSearchParams();
    if (input.query) qs.set('q', input.query);
    if (input.collection) qs.set('collection', input.collection);
    if (input.period) qs.set('period', input.period);
    if (input.tradition) qs.set('tradition', input.tradition);
    if (input.kind) qs.set('kind', input.kind);
    if (input.language) qs.set('language', input.language);
    if (input.format) qs.set('format', input.format);
    if (input.has_audio) qs.set('has_audio', 'true');
    qs.set('limit', String(input.limit ?? 4));
    return fetchLibraryJson(`/api/librarian/search?${qs.toString()}`);
  },
});
