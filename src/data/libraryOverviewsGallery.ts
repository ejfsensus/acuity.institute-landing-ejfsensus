import galleryManifestJson from './libraryOverviewGallery.json';
import { canReadEbook, type LibraryBook, type LibraryOverview, type LibraryOverviewGallery } from './library';
import { buildTimeline, type TimelineEntry } from './libraryTimeline';

export type GalleryMode = 'world' | 'exhibition' | 'constellations';
export type GalleryScope = 'all' | 'overviews' | 'presentations';
export type GalleryFormatFilter = 'all' | 'pptx';

export type GallerySheetMeta = {
  file: string;
  cols: number;
  rows: number;
  r2Url?: string;
};

export type GalleryManifestItem = {
  id: string;
  pages: number;
  aspect: number;
  samplePages: number[];
  palette: string[];
  sheet?: number;
  tile?: number;
  heroUrl?: string;
  stripUrl?: string;
};

export type GalleryManifest = {
  version: number;
  sheets: GallerySheetMeta[];
  items: Record<string, GalleryManifestItem>;
};

export type OverviewGalleryItem = {
  id: string;
  kind: 'overview' | 'presentation';
  title: string;
  fullTitle: string;
  variantLabel?: string;
  author: string;
  collection: string;
  categoryKey: string;
  categoryLabel: string;
  period: string;
  era: string;
  dateLabel?: string;
  description: string;
  language: string;
  pages: number;
  imageOnly: boolean;
  pdf: string;
  pdfSha256: string;
  pdfBytes?: number;
  pptx?: string;
  accent: string;
  tags: string[];
  sourceBook: LibraryBook;
  sourceBookId: string;
  canReadSourceEbook: boolean;
  hasAudio: boolean;
  ttsUrl?: string;
  captured: boolean;
  sheet?: number;
  tile?: number;
  aspect: number;
  samplePages: number[];
  palette: [string, string];
  heroUrl?: string;
  stripUrl?: string;
};

export const bundledGalleryManifest: GalleryManifest = galleryManifestJson as GalleryManifest;

const ACCENT_PALETTES: Record<string, [string, string]> = {
  gold: ['#d4a843', '#6b5324'],
  sage: ['#8fb098', '#354b41'],
  violet: ['#9b8ec4', '#3f355c'],
};

const PDF_SHA_RE = /\/([a-f0-9]{64})\.pdf(?:[?#]|$)/i;
const VARIANT_RE = /\s*\((EPUB source|PDF source)\)\s*$/i;
const SUFFIX_RE = /\s*[—–-]\s*visual overview\s*(?=\(|$)/i;

export function extractPdfSha256(url: string | undefined, assets?: { format: string; sha256: string }[]): string {
  const fromAsset = assets?.find(a => a.format === 'pdf' && /^[a-f0-9]{64}$/i.test(a.sha256))?.sha256;
  if (fromAsset) return fromAsset.toLowerCase();
  const match = url ? PDF_SHA_RE.exec(url) : null;
  return match ? match[1].toLowerCase() : '';
}

export function selectSamplePages(numPages: number, maxSamples = 6): number[] {
  const total = Math.max(1, Math.trunc(numPages) || 1);
  if (total <= maxSamples) return Array.from({ length: total }, (_, i) => i + 1);
  if (maxSamples <= 1) return [1];
  const picks = new Set<number>([1, total]);
  const steps = maxSamples - 1;
  for (let i = 1; i < steps; i++) {
    picks.add(Math.round(1 + (i * (total - 1)) / steps));
  }
  const ordered = [...picks].sort((a, b) => a - b);
  for (let p = 2; ordered.length < maxSamples && p < total; p++) {
    if (!picks.has(p)) {
      picks.add(p);
      ordered.push(p);
    }
  }
  return ordered.sort((a, b) => a - b).slice(0, maxSamples);
}

function cleanOverviewTitle(raw: string): { title: string; variantLabel?: string } {
  const variantMatch = VARIANT_RE.exec(raw);
  const variantLabel = variantMatch ? variantMatch[1] : undefined;
  const title = raw.replace(VARIANT_RE, '').replace(SUFFIX_RE, '').trim();
  return { title: title || raw, variantLabel };
}

function resolvePreview(
  pdfSha256: string,
  pages: number,
  accent: string,
  manifest: GalleryManifest,
  liveGallery?: LibraryOverviewGallery,
) {
  const entry = pdfSha256 ? manifest.items[pdfSha256] : undefined;
  const fallbackPalette = ACCENT_PALETTES[accent] ?? ACCENT_PALETTES.gold;
  const paletteRaw = liveGallery?.palette ?? entry?.palette;
  const palette: [string, string] =
    paletteRaw && paletteRaw.length >= 2
      ? [paletteRaw[0], paletteRaw[1]]
      : paletteRaw && paletteRaw.length === 1
        ? [paletteRaw[0], fallbackPalette[1]]
        : fallbackPalette;
  const heroUrl = liveGallery?.heroUrl ?? entry?.heroUrl;
  const stripUrl = liveGallery?.stripUrl ?? entry?.stripUrl;
  const sheet = entry?.sheet;
  const tile = entry?.tile;
  const samplePages =
    liveGallery?.samplePages?.length
      ? liveGallery.samplePages
      : entry?.samplePages?.length
        ? entry.samplePages
        : selectSamplePages(pages);
  const aspect = liveGallery?.aspect ?? entry?.aspect ?? 16 / 9;
  const captured = sheet !== undefined && tile !== undefined;
  return { palette, heroUrl, stripUrl, sheet, tile, samplePages, aspect, captured };
}

function mapOverviewItem(
  overview: LibraryOverview,
  book: LibraryBook,
  timelineEntry: TimelineEntry | undefined,
  manifest: GalleryManifest,
): OverviewGalleryItem | null {
  if (!overview.pdf) return null;
  const pdfSha256 = extractPdfSha256(overview.pdf, overview.assets);
  const { title, variantLabel } = cleanOverviewTitle(overview.title);
  const pages = Math.max(1, overview.pages || 1);
  const preview = resolvePreview(pdfSha256, pages, book.accent, manifest, overview.gallery);
  return {
    id: overview.id,
    kind: 'overview',
    title,
    fullTitle: overview.title,
    variantLabel,
    author: book.translator ? `${book.author} (trans. ${book.translator})` : book.author,
    collection: book.collection || book.categoryLabel || 'General',
    categoryKey: book.categoryKey || '',
    categoryLabel: book.categoryLabel || book.collection || 'General',
    period: book.period || timelineEntry?.date?.label || '',
    era: timelineEntry?.era || 'undated',
    dateLabel: timelineEntry?.date?.label,
    description: book.shortDescription || book.description || '',
    language: overview.language || book.language || 'English',
    pages,
    imageOnly: overview.imageOnly,
    pdf: overview.pdf,
    pdfSha256,
    pdfBytes: overview.pdfBytes,
    pptx: overview.pptx,
    accent: book.accent || 'gold',
    tags: book.tags || [],
    sourceBook: book,
    sourceBookId: book.id,
    canReadSourceEbook: canReadEbook(book),
    hasAudio: Boolean(book.audio),
    ttsUrl: book.ttsUrl,
    ...preview,
  };
}

function mapPresentationItem(
  book: LibraryBook,
  timelineEntry: TimelineEntry | undefined,
  manifest: GalleryManifest,
): OverviewGalleryItem | null {
  if (book.kind !== 'presentation' || !book.pdf) return null;
  const pdfSha256 = extractPdfSha256(book.pdf, book.assets);
  const pages = Math.max(1, book.pages || 1);
  const preview = resolvePreview(pdfSha256, pages, book.accent, manifest);
  return {
    id: book.id,
    kind: 'presentation',
    title: book.title,
    fullTitle: book.subtitle ? `${book.title} — ${book.subtitle}` : book.title,
    variantLabel: 'Research deck',
    author: book.author || 'Acuity Institute',
    collection: 'Research presentations',
    categoryKey: book.categoryKey || 'Presentations',
    categoryLabel: book.categoryLabel || 'Research presentations',
    period: book.period || 'Contemporary research presentation',
    era: timelineEntry?.era || 'contemporary',
    dateLabel: timelineEntry?.date?.label,
    description: book.shortDescription || book.description || '',
    language: book.language || 'English',
    pages,
    imageOnly: true,
    pdf: book.pdf,
    pdfSha256,
    pdfBytes: book.pdfBytes,
    pptx: book.pptx,
    accent: book.accent || 'gold',
    tags: book.tags || [],
    sourceBook: book,
    sourceBookId: book.id,
    canReadSourceEbook: false,
    hasAudio: Boolean(book.audio),
    ttsUrl: book.ttsUrl,
    ...preview,
  };
}

export function buildOverviewGalleryItems(
  books: LibraryBook[],
  manifest: GalleryManifest = bundledGalleryManifest,
): OverviewGalleryItem[] {
  const timelineEntries = buildTimeline(books, 'content');
  const timelineById = new Map<string, TimelineEntry>(timelineEntries.map(entry => [entry.book.id, entry]));

  const seenOverviewIds = new Set<string>();
  const overviews: OverviewGalleryItem[] = [];
  const presentations: OverviewGalleryItem[] = [];

  for (const book of books) {
    const timelineEntry = timelineById.get(book.id);
    if (book.overviews?.length) {
      for (const overview of book.overviews) {
        if (seenOverviewIds.has(overview.id)) continue;
        seenOverviewIds.add(overview.id);
        const mapped = mapOverviewItem(overview, book, timelineEntry, manifest);
        if (mapped) overviews.push(mapped);
      }
    }
    if (book.kind === 'presentation') {
      const mapped = mapPresentationItem(book, timelineEntry, manifest);
      if (mapped) presentations.push(mapped);
    }
  }

  // Place captured real-slide decks first (strip-enabled heroes lead!) so the camera opens
  // directly onto crisp illuminated plates, followed by the remaining decks in curated order.
  const rank = (item: OverviewGalleryItem) => (item.stripUrl ? 0 : item.captured ? 1 : item.pptx ? 2 : 3);
  const sortGroup = (list: OverviewGalleryItem[]) =>
    list.sort((a, b) => rank(a) - rank(b));

  return [...sortGroup(overviews), ...sortGroup(presentations)];
}

export type GalleryFilters = {
  scope: GalleryScope;
  collection: string;
  format: GalleryFormatFilter;
  query: string;
};

export function filterGalleryItems(items: OverviewGalleryItem[], filters: GalleryFilters): OverviewGalleryItem[] {
  const terms = filters.query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(item => {
    if (filters.scope === 'overviews' && item.kind !== 'overview') return false;
    if (filters.scope === 'presentations' && item.kind !== 'presentation') return false;
    if (filters.collection !== 'all' && item.collection !== filters.collection) return false;
    if (filters.format === 'pptx' && !item.pptx) return false;
    if (!terms.length) return true;
    const haystack = [
      item.title,
      item.fullTitle,
      item.author,
      item.collection,
      item.categoryLabel,
      item.period,
      item.description,
      item.variantLabel ?? '',
      ...item.tags,
    ]
      .join(' ')
      .toLocaleLowerCase();
    return terms.every(term => haystack.includes(term));
  });
}

export function getGalleryCollections(items: OverviewGalleryItem[], scope: GalleryScope): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (scope === 'overviews' && item.kind !== 'overview') continue;
    if (scope === 'presentations' && item.kind !== 'presentation') continue;
    counts.set(item.collection, (counts.get(item.collection) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export function formatGalleryStats(items: OverviewGalleryItem[]) {
  let slides = 0;
  let pptxCount = 0;
  let capturedCount = 0;
  for (const item of items) {
    slides += item.pages;
    if (item.pptx) pptxCount++;
    if (item.captured) capturedCount++;
  }
  return { count: items.length, slides, pptxCount, capturedCount };
}
