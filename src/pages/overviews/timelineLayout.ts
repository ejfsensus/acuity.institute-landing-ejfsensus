import { eras } from '../../data/libraryTimeline';
import type { OverviewGalleryItem, TimelineBasis } from '../../data/libraryOverviewsGallery';

export type TimelineEraBand = {
  id: string;
  label: string;
  shortLabel: string;
  count: number;
  uStart: number;
  uEnd: number;
  uMid: number;
  startYear: number | null;
  endYear: number | null;
};

export type TimelineTick = {
  u: number;
  label: string;
  major: boolean;
  eraId: string;
};

export type TimelineItemLayout = {
  id: string;
  item: OverviewGalleryItem;
  index: number;
  eraId: string;
  year: number | null;
  dateLabel: string;
  anchorU: number;
  spacedU: number;
  stackRank: number;
  stackSize: number;
  macroJitterY: number;
  macroTiltZ: number;
};

export type TimelineLayout = {
  basis: TimelineBasis;
  items: TimelineItemLayout[];
  byId: Map<string, TimelineItemLayout>;
  bands: TimelineEraBand[];
  ticks: TimelineTick[];
  datedCount: number;
  undatedCount: number;
};

const LANDMARK_YEARS = [-2000, -1000, -500, 1, 500, 1000, 1500, 1650, 1800, 1850, 1900, 1925, 1950, 1975, 2000, 2026];
const ERA_SHORT_LABELS: Record<string, string> = {
  'early-antiquity': '<500 BCE',
  antiquity: '500 BCE–499',
  '500-1499': '500–1499',
  '1500-1799': '1500–1799',
  '1800-1849': '1800–1849',
  '1850-1899': '1850–1899',
  '1900-1949': '1900–1949',
  '1950-1999': '1950–1999',
  '2000-present': '2000+',
  undated: 'Undated',
};

const titleCollator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
const yearCoordinate = (year: number) => (year < 0 ? year + 1 : year);

export function formatTimelineYear(year: number): string {
  if (year < 0) return `${Math.abs(year)} BCE`;
  if (year < 1000) return `${year} CE`;
  return String(year);
}

function hashUnit(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

function eraBounds(eraId: string, works: OverviewGalleryItem[], basis: TimelineBasis): [number | null, number | null] {
  if (eraId === 'undated') return [null, null];
  const idx = eras.findIndex(e => e.id === eraId);
  if (idx < 0) return [null, null];
  const era = eras[idx];
  const years = works
    .map(item => (basis === 'content' ? item.contentYear : item.publicationYear))
    .filter((y): y is number => y !== null && Number.isFinite(y));
  const minWork = years.length ? Math.min(...years) : -3000;
  const maxWork = years.length ? Math.max(...years) : 2026;
  const start = idx === 0 ? Math.min(-3000, minWork) : eras[idx - 1].through + 1;
  const end = Number.isFinite(era.through) ? era.through : Math.max(2026, maxWork);
  return [start, end];
}

function mapYearToBand(year: number, startYear: number, endYear: number, band: { uStart: number; uEnd: number }): number {
  const s = yearCoordinate(startYear);
  const e = yearCoordinate(endYear);
  const span = Math.max(1, e - s);
  const frac = Math.max(0, Math.min(1, (yearCoordinate(year) - s) / span));
  const pad = Math.min(0.008, (band.uEnd - band.uStart) * 0.08);
  return band.uStart + pad + frac * Math.max(0, band.uEnd - band.uStart - pad * 2);
}

/**
 * Pool-adjacent-violators isotonic spacing over [0.02, 0.98] so every item
 * keeps exact chronological order and gets guaranteed uniform separation at micro zoom.
 */
function solveSpacedU(anchors: number[], minU = 0.02, maxU = 0.98): number[] {
  const count = anchors.length;
  if (count <= 0) return [];
  if (count === 1) return [anchors[0]];
  const step = (maxU - minU) / Math.max(1, count - 1);
  const pools: { sum: number; size: number }[] = [];
  for (let i = 0; i < count; i++) {
    const pool = { sum: anchors[i] - i * step, size: 1 };
    let prev = pools[pools.length - 1];
    while (prev && prev.sum / prev.size > pool.sum / pool.size) {
      pool.sum += prev.sum;
      pool.size += prev.size;
      pools.pop();
      prev = pools[pools.length - 1];
    }
    pools.push(pool);
  }
  const out = new Array<number>(count);
  let idx = 0;
  const lastBase = maxU - (count - 1) * step;
  for (const pool of pools) {
    const base = Math.min(lastBase, Math.max(minU, pool.sum / pool.size));
    const limit = idx + pool.size;
    for (; idx < limit; idx++) {
      out[idx] = Math.max(minU, Math.min(maxU, base + idx * step));
    }
  }
  // Guarantee strict non-decreasing sequence against floating point rounding.
  for (let i = 1; i < count; i++) {
    if (out[i] < out[i - 1]) out[i] = out[i - 1];
  }
  return out;
}

export function buildTimelineLayout(items: OverviewGalleryItem[], basis: TimelineBasis): TimelineLayout {
  const getYear = (it: OverviewGalleryItem) => (basis === 'content' ? it.contentYear : it.publicationYear);
  const getEra = (it: OverviewGalleryItem) => (basis === 'content' ? it.contentEra : it.publicationEra);
  const getLabel = (it: OverviewGalleryItem) => (basis === 'content' ? it.contentDateLabel : it.publicationDateLabel);

  const buckets = new Map<string, OverviewGalleryItem[]>();
  let datedCount = 0;
  let undatedCount = 0;

  for (const item of items) {
    const eraId = getEra(item) || 'undated';
    const list = buckets.get(eraId) ?? [];
    list.push(item);
    buckets.set(eraId, list);
    if (eraId === 'undated' || getYear(item) === null) undatedCount++;
    else datedCount++;
  }

  const orderedEraIds = [
    ...eras.map(e => e.id as string).filter(id => (buckets.get(id)?.length ?? 0) > 0),
    ...(buckets.has('undated') ? ['undated'] : []),
  ];

  const domainStart = 0.02;
  const domainEnd = 0.98;
  const domainSpan = domainEnd - domainStart;
  const total = Math.max(1, items.length);

  // Blended equal + proportional era widths keep ancient eras browsable while giving dense eras breathing room.
  const rawWeights = orderedEraIds.map(id => {
    const count = buckets.get(id)?.length ?? 0;
    const eq = 1 / Math.max(1, orderedEraIds.length);
    const prop = count / total;
    return Math.max(0.055, 0.34 * eq + 0.66 * prop);
  });
  const weightSum = rawWeights.reduce((a, b) => a + b, 0) || 1;

  const bands: TimelineEraBand[] = [];
  let cursor = domainStart;
  orderedEraIds.forEach((eraId, idx) => {
    const width = (rawWeights[idx] / weightSum) * domainSpan;
    const works = buckets.get(eraId) ?? [];
    works.sort(
      (a, b) =>
        (getYear(a) ?? Infinity) - (getYear(b) ?? Infinity) ||
        titleCollator.compare(a.title, b.title) ||
        titleCollator.compare(a.id, b.id),
    );
    const eraMeta = eras.find(e => e.id === eraId);
    const [startYear, endYear] = eraBounds(eraId, works, basis);
    const uStart = cursor;
    const uEnd = idx === orderedEraIds.length - 1 ? domainEnd : cursor + width;
    bands.push({
      id: eraId,
      label: eraMeta?.label ?? 'Undated works',
      shortLabel: ERA_SHORT_LABELS[eraId] ?? eraId,
      count: works.length,
      uStart,
      uEnd,
      uMid: (uStart + uEnd) * 0.5,
      startYear,
      endYear,
    });
    cursor = uEnd;
  });

  // Flatten sorted items and compute raw chronological anchorU.
  const flat: Array<{
    item: OverviewGalleryItem;
    eraId: string;
    year: number | null;
    dateLabel: string;
    anchorU: number;
  }> = [];

  for (const band of bands) {
    const works = buckets.get(band.id) ?? [];
    works.forEach((item, idx) => {
      const year = getYear(item);
      let anchorU: number;
      if (band.id === 'undated' || year === null || band.startYear === null || band.endYear === null) {
        const pad = Math.min(0.01, (band.uEnd - band.uStart) * 0.08);
        const frac = works.length <= 1 ? 0.5 : idx / (works.length - 1);
        anchorU = band.uStart + pad + frac * Math.max(0, band.uEnd - band.uStart - pad * 2);
      } else {
        anchorU = mapYearToBand(year, band.startYear, band.endYear, band);
      }
      flat.push({
        item,
        eraId: band.id,
        year,
        dateLabel: getLabel(item) || 'Undated',
        anchorU,
      });
    });
  }

  const anchors = flat.map(entry => entry.anchorU);
  const spaced = solveSpacedU(anchors, domainStart, domainEnd);

  // Macro pile binning: items whose anchorU falls within Δu < 0.018 form a dimensional stack.
  const BIN_GAP = 0.018;
  const groups: number[][] = [];
  for (let i = 0; i < flat.length; i++) {
    const prevGroup = groups[groups.length - 1];
    if (prevGroup && flat[i].eraId === flat[prevGroup[0]].eraId && flat[i].anchorU - flat[prevGroup[0]].anchorU < BIN_GAP) {
      prevGroup.push(i);
    } else {
      groups.push([i]);
    }
  }

  const layoutItems = new Array<TimelineItemLayout>(flat.length);
  const byId = new Map<string, TimelineItemLayout>();

  for (const group of groups) {
    const stackSize = group.length;
    group.forEach((flatIdx, rank) => {
      const row = flat[flatIdx];
      const h = hashUnit(row.item.id);
      const sign = rank % 2 === 0 ? 1 : -1;
      const macroJitterY =
        stackSize === 1
          ? (h - 0.5) * 0.35
          : Math.min(0.92, rank * 0.14) * (rank === 0 ? 0 : 1) + (h - 0.5) * 0.08;
      const macroTiltZ = rank === 0 ? 0 : sign * Math.min(0.11, 0.02 + rank * 0.013);
      const itemLayout: TimelineItemLayout = {
        id: row.item.id,
        item: row.item,
        index: flatIdx,
        eraId: row.eraId,
        year: row.year,
        dateLabel: row.dateLabel,
        anchorU: row.anchorU,
        spacedU: spaced[flatIdx],
        stackRank: rank,
        stackSize,
        macroJitterY,
        macroTiltZ,
      };
      layoutItems[flatIdx] = itemLayout;
      byId.set(row.item.id, itemLayout);
    });
  }

  // Chronological ruler ticks: era boundaries (major) + intermediate historical landmarks (minor).
  const ticks: TimelineTick[] = [];
  const tickSet = new Set<string>();
  const addTick = (u: number, label: string, major: boolean, eraId: string) => {
    const key = `${Math.round(u * 1000)}|${label}`;
    if (tickSet.has(key)) return;
    tickSet.add(key);
    ticks.push({ u, label, major, eraId });
  };

  for (const band of bands) {
    if (band.id === 'undated') {
      addTick(band.uMid, 'Undated', true, band.id);
      continue;
    }
    if (band.startYear !== null) {
      addTick(band.uStart, formatTimelineYear(band.startYear), true, band.id);
    }
    if (band.startYear !== null && band.endYear !== null) {
      for (const yr of LANDMARK_YEARS) {
        if (yr > band.startYear && yr < band.endYear) {
          const u = mapYearToBand(yr, band.startYear, band.endYear, band);
          if (Math.abs(u - band.uStart) > 0.02 && Math.abs(band.uEnd - u) > 0.02) {
            addTick(u, formatTimelineYear(yr), false, band.id);
          }
        }
      }
    }
  }
  const lastDated = [...bands].reverse().find(b => b.id !== 'undated' && b.endYear !== null);
  if (lastDated && lastDated.endYear !== null) {
    addTick(lastDated.uEnd, formatTimelineYear(lastDated.endYear), true, lastDated.id);
  }
  ticks.sort((a, b) => a.u - b.u);

  return {
    basis,
    items: layoutItems,
    byId,
    bands,
    ticks,
    datedCount,
    undatedCount,
  };
}
