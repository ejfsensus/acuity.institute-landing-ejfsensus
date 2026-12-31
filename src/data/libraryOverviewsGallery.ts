import galleryManifestJson from './libraryOverviewGallery.json';
import { canReadEbook, type LibraryBook, type LibraryOverview, type LibraryOverviewGallery } from './library';
import { buildTimeline, eras, type TimelineEntry } from './libraryTimeline';

export type GalleryMode = 'world' | 'exhibition' | 'timeline' | 'constellations';
export type TimelineBasis = 'content' | 'publication';
export type ConstellationDomain =
  | 'Esoteric'
  | 'Philosophy'
  | 'Scripture & Wisdom'
  | 'Culture & Science'
  | 'Research';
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
  constellation: string;
  constellationDomain: ConstellationDomain;
  categoryKey: string;
  categoryLabel: string;
  period: string;
  era: string;
  dateLabel?: string;
  contentYear: number | null;
  contentDateLabel: string;
  contentEra: string;
  contentBasis: string;
  publicationYear: number | null;
  publicationDateLabel: string;
  publicationEra: string;
  publicationBasis: string;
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

const GNOSTIC_PRES_RE = /gnostic|nag hammadi|barbelo|jeu|bruce codex|pistis|archon|pleroma|demiurge|apocryph/i;
const ESOTERIC_PRES_RE = /hermetic|alchem|kabbal|sefir|zohar|solomon|tarot|occult|magic|emerald|astral|astrolog|celestial|firmament|sphere|cosmos|enoch|zodiac|star|planet|quantum/i;

export function resolveConstellation(
  kind: 'overview' | 'presentation',
  book: LibraryBook,
): { constellation: string; domain: ConstellationDomain } {
  const tags = (book.tags || []).map(t => t.toLowerCase());
  const hay = `${book.title || ''} ${tags.join(' ')}`;

  if (kind === 'presentation') {
    if (GNOSTIC_PRES_RE.test(hay)) {
      return { constellation: 'Research · Gnostic & Apocrypha', domain: 'Research' };
    }
    if (ESOTERIC_PRES_RE.test(hay)) {
      return { constellation: 'Research · Esoteric & Cosmology', domain: 'Research' };
    }
    return { constellation: 'Research · Consciousness & Synthesis', domain: 'Research' };
  }

  const col = (book.collection || book.categoryLabel || '').trim();
  const p0 = (book.categoryPath?.[0] || '').trim();

  if (col === 'Hermeticism') return { constellation: 'Hermeticism & Alchemy', domain: 'Esoteric' };
  if (col === 'Kabbalah' || col === 'Judaism' || col === 'Medieval Jewish Philosophy') {
    return { constellation: 'Kabbalah & Jewish Mysticism', domain: 'Esoteric' };
  }
  if (col === 'Christian Mysticism' || col === 'Christian' || col === 'Early Church Fathers') {
    return { constellation: 'Christian Mysticism & Patristics', domain: 'Scripture & Wisdom' };
  }
  if (col === 'Occult' || col === 'Theosophy') {
    return { constellation: 'Occult & Theosophy', domain: 'Esoteric' };
  }
  if (col === 'Sufism' || col === 'Islam' || col === 'Islamic Philosophy' || col === 'Bahai') {
    return { constellation: 'Sufism & Islamic Traditions', domain: 'Scripture & Wisdom' };
  }
  if (col === 'Astrology and Cosmology') {
    return { constellation: 'Astrology, Cosmology & Science', domain: 'Culture & Science' };
  }
  if (col === 'Neoplatonism' || col === 'Ancient Greek Philosophy' || col === 'Stoicism') {
    return { constellation: 'Neoplatonism & Classical Philosophy', domain: 'Philosophy' };
  }
  if (col === 'Modern Philosophy' || col === 'Rationalism' || col === 'Process Philosophy') {
    return { constellation: 'Modern Philosophy & Rationalism', domain: 'Philosophy' };
  }
  if (
    col === 'Gnostic' ||
    col === 'Apocrypha and Pseudepigrapha' ||
    col === 'Egyptian' ||
    col === 'Mesopotamian' ||
    col === 'Zoroastrian'
  ) {
    return { constellation: 'Gnostic & Ancient Sacred Texts', domain: 'Scripture & Wisdom' };
  }
  if (
    col === 'Buddhism' ||
    col === 'Buddhist' ||
    col === 'Buddhist Philosophy' ||
    col === 'Hinduism' ||
    col === 'Hindu' ||
    col === 'Vedanta' ||
    col === 'Kashmir Shaivism' ||
    col === 'Daoist Philosophy' ||
    col === 'Taoist' ||
    col === 'Neo-Confucian Philosophy' ||
    col === 'Sikh' ||
    col === 'Sacred Texts'
  ) {
    return { constellation: 'Eastern Wisdom & Dharma', domain: 'Scripture & Wisdom' };
  }
  if (col === 'Wellbeing' || p0 === 'Health' || p0 === 'Original Works' || col === 'Ethan James Farrell') {
    return { constellation: 'Wellbeing & Original Works', domain: 'Culture & Science' };
  }
  if (col === 'General' || p0 === 'Miscellaneous') {
    if (tags.includes('history') || tags.includes('science') || tags.includes('geometry')) {
      return { constellation: 'Astrology, Cosmology & Science', domain: 'Culture & Science' };
    }
    if (tags.includes('anthropology') || tags.includes('archaeology') || tags.includes('linguistics')) {
      return { constellation: 'Anthropology, Myth & Origins', domain: 'Culture & Science' };
    }
    if (tags.includes('aesthetics') || tags.includes('music') || tags.includes('symbolism')) {
      return { constellation: 'Aesthetics, Music & Symbolism', domain: 'Culture & Science' };
    }
    if (tags.includes('ecology') || tags.includes('systems') || tags.includes('nature')) {
      return { constellation: 'Ecology, Nature & Systems', domain: 'Culture & Science' };
    }
    return { constellation: 'Wellbeing & Original Works', domain: 'Culture & Science' };
  }
  return { constellation: col || 'Wellbeing & Original Works', domain: 'Culture & Science' };
}

function parseFallbackPeriodYear(period: string | undefined): number | null {
  if (!period) return null;
  const bce = /(\d{1,4})\s*bce/i.exec(period);
  if (bce) return -parseInt(bce[1], 10);
  const year = /\b(1[0-9]{3}|20[0-2][0-9]|[5-9]\d{2})\b/.exec(period);
  if (year) return parseInt(year[1], 10);
  return null;
}

function eraIdForYear(year: number | null): string {
  if (year === null || !Number.isFinite(year)) return 'undated';
  return eras.find(era => year <= era.through)?.id ?? 'undated';
}

function mapOverviewItem(
  overview: LibraryOverview,
  book: LibraryBook,
  contentEntry: TimelineEntry | undefined,
  pubEntry: TimelineEntry | undefined,
  manifest: GalleryManifest,
): OverviewGalleryItem | null {
  if (!overview.pdf) return null;
  const pdfSha256 = extractPdfSha256(overview.pdf, overview.assets);
  const { title, variantLabel } = cleanOverviewTitle(overview.title);
  const pages = Math.max(1, overview.pages || 1);
  const preview = resolvePreview(pdfSha256, pages, book.accent, manifest, overview.gallery);
  const { constellation, domain: constellationDomain } = resolveConstellation('overview', book);

  const fallbackYear = parseFallbackPeriodYear(book.period);
  const fallbackEra = eraIdForYear(fallbackYear);

  const publicationYear = pubEntry?.date?.start ?? fallbackYear;
  const publicationDateLabel = pubEntry?.date?.label ?? (fallbackYear !== null ? String(fallbackYear) : 'Undated');
  const publicationEra = pubEntry?.date ? pubEntry.era : fallbackEra;
  const publicationBasis = pubEntry?.date?.basis ?? (fallbackYear !== null ? 'Record period' : 'Undated');

  const contentYear = contentEntry?.date?.start ?? publicationYear;
  const contentDateLabel = contentEntry?.date?.label ?? publicationDateLabel;
  const contentEra = contentEntry?.date ? contentEntry.era : publicationEra;
  const contentBasis = contentEntry?.date?.basis ?? (pubEntry?.date ? `${pubEntry.date.basis} (publication date)` : publicationBasis);

  return {
    id: overview.id,
    kind: 'overview',
    title,
    fullTitle: overview.title,
    variantLabel,
    author: book.translator ? `${book.author} (trans. ${book.translator})` : book.author,
    collection: book.collection || book.categoryLabel || 'General',
    constellation,
    constellationDomain,
    categoryKey: book.categoryKey || '',
    categoryLabel: book.categoryLabel || book.collection || 'General',
    period: book.period || contentDateLabel || '',
    era: contentEra,
    dateLabel: contentDateLabel !== 'Undated' ? contentDateLabel : undefined,
    contentYear,
    contentDateLabel,
    contentEra,
    contentBasis,
    publicationYear,
    publicationDateLabel,
    publicationEra,
    publicationBasis,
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
  manifest: GalleryManifest,
): OverviewGalleryItem | null {
  if (book.kind !== 'presentation' || !book.pdf) return null;
  const pdfSha256 = extractPdfSha256(book.pdf, book.assets);
  const pages = Math.max(1, book.pages || 1);
  const preview = resolvePreview(pdfSha256, pages, book.accent, manifest);
  const { constellation, domain: constellationDomain } = resolveConstellation('presentation', book);
  return {
    id: book.id,
    kind: 'presentation',
    title: book.title,
    fullTitle: book.subtitle ? `${book.title} — ${book.subtitle}` : book.title,
    variantLabel: 'Research deck',
    author: book.author || 'Acuity Institute',
    collection: 'Research presentations',
    constellation,
    constellationDomain,
    categoryKey: book.categoryKey || 'Presentations',
    categoryLabel: book.categoryLabel || 'Research presentations',
    period: book.period || 'Contemporary research presentation',
    era: '2000-present',
    dateLabel: '2026 · Contemporary',
    contentYear: 2026,
    contentDateLabel: '2026 · Contemporary',
    contentEra: '2000-present',
    contentBasis: 'Contemporary research presentation',
    publicationYear: 2026,
    publicationDateLabel: '2026 · Contemporary',
    publicationEra: '2000-present',
    publicationBasis: 'Contemporary research presentation',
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
  const contentEntries = buildTimeline(books, 'content');
  const pubEntries = buildTimeline(books, 'publication');
  const contentById = new Map<string, TimelineEntry>(contentEntries.map(entry => [entry.book.id, entry]));
  const pubById = new Map<string, TimelineEntry>(pubEntries.map(entry => [entry.book.id, entry]));

  const seenOverviewIds = new Set<string>();
  const overviews: OverviewGalleryItem[] = [];
  const presentations: OverviewGalleryItem[] = [];

  for (const book of books) {
    const contentEntry = contentById.get(book.id);
    const pubEntry = pubById.get(book.id);
    if (book.overviews?.length) {
      for (const overview of book.overviews) {
        if (seenOverviewIds.has(overview.id)) continue;
        seenOverviewIds.add(overview.id);
        const mapped = mapOverviewItem(overview, book, contentEntry, pubEntry, manifest);
        if (mapped) overviews.push(mapped);
      }
    }
    if (book.kind === 'presentation') {
      const mapped = mapPresentationItem(book, manifest);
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
