import type { OverviewGalleryItem } from '../../data/libraryOverviewsGallery';

export const CONSTELLATION_STACK_VISIBLE = 8;
export const CONSTELLATION_EXPANDED_CELL_W = 3.15;
export const CONSTELLATION_EXPANDED_CELL_H = 1.98;

export type ConstellationCluster = {
  name: string;
  domain: string;
  count: number;
  cx: number;
  cy: number;
  stackBottomY: number;
  expandedWidth: number;
  expandedHeight: number;
  accent: string;
  sampleTitles: string[];
};

export type ConstellationSlot = {
  id: string;
  clusterName: string;
  rankInCluster: number;
  macroX: number;
  macroY: number;
  macroZ: number;
  macroRotZ: number;
  macroScale: number;
  macroVisible: boolean;
  expandedX: number;
  expandedY: number;
  expandedZ: number;
};

export type ConstellationLayout = {
  clusters: ConstellationCluster[];
  clusterByName: Map<string, ConstellationCluster>;
  slots: Map<string, ConstellationSlot>;
};

const SPACING_X = 9.2;
const SPACING_Y = 6.2;

function hashSigned(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (((h >>> 0) % 1000) / 500) - 1;
}

export function buildConstellationLayout(activeItems: OverviewGalleryItem[]): ConstellationLayout {
  const groups = new Map<string, OverviewGalleryItem[]>();
  for (const item of activeItems) {
    const key = item.constellation || item.collection || 'General';
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }

  const sortedGroups = [...groups.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );

  const n = sortedGroups.length;
  const clusters: ConstellationCluster[] = [];
  const clusterByName = new Map<string, ConstellationCluster>();
  const slots = new Map<string, ConstellationSlot>();
  if (n === 0) return { clusters, clusterByName, slots };

  // Wide, strictly collision-free aspect-aware grid with gentle celestial row stagger.
  const gridCols = Math.max(1, Math.min(5, Math.ceil(Math.sqrt(n * 1.48))));
  const gridRows = Math.ceil(n / gridCols);

  sortedGroups.forEach(([name, list], groupIdx) => {
    const gRow = Math.floor(groupIdx / gridCols);
    const itemsInRow = gRow === gridRows - 1 ? n - gRow * gridCols : gridCols;
    const gCol = groupIdx % gridCols;

    const staggerX = gridRows > 1 && gRow % 2 === 1 ? SPACING_X * 0.18 : 0;
    const organicX = n > 1 ? hashSigned(name + ':x') * 0.42 : 0;
    const organicY = n > 1 ? hashSigned(name + ':y') * 0.28 : 0;
    const cx = (gCol - (itemsInRow - 1) * 0.5) * SPACING_X + staggerX + organicX;
    const cy = -(gRow - (gridRows - 1) * 0.5) * SPACING_Y + organicY;

    const expCols = Math.max(2, Math.min(6, Math.ceil(Math.sqrt(list.length * 1.45))));
    const expRows = Math.ceil(list.length / expCols);
    const expandedWidth = expCols * CONSTELLATION_EXPANDED_CELL_W;
    const expandedHeight = expRows * CONSTELLATION_EXPANDED_CELL_H;

    const visibleDepth = Math.min(list.length, CONSTELLATION_STACK_VISIBLE);
    const stackBottomY = cy - 0.85 - Math.max(0, visibleDepth - 1) * 0.085;

    const cluster: ConstellationCluster = {
      name,
      domain: list[0]?.constellationDomain ?? 'Esoteric',
      count: list.length,
      cx,
      cy,
      stackBottomY,
      expandedWidth,
      expandedHeight,
      accent: list[0]?.palette[0] ?? '#d4a843',
      sampleTitles: list.slice(0, 3).map(it => it.title),
    };
    clusters.push(cluster);
    clusterByName.set(name, cluster);

    list.forEach((item, rank) => {
      const col = rank % expCols;
      const row = Math.floor(rank / expCols);
      const expandedX = cx + (col - (expCols - 1) * 0.5) * CONSTELLATION_EXPANDED_CELL_W;
      const expandedY = cy - (row - (expRows - 1) * 0.5) * CONSTELLATION_EXPANDED_CELL_H;

      const macroVisible = rank < CONSTELLATION_STACK_VISIBLE;
      const sign = rank % 2 === 0 ? 1 : -1;
      const macroX = macroVisible ? cx + sign * rank * 0.14 : cx;
      const macroY = macroVisible ? cy - rank * 0.085 + (rank > 0 ? Math.sin(rank * 1.2) * 0.06 : 0) : cy;
      const macroZ = macroVisible ? 0.28 - rank * 0.048 : -0.25;
      const macroRotZ = macroVisible && rank > 0 ? sign * (0.025 + rank * 0.016) : 0;
      const macroScale = macroVisible ? Math.max(0.84, 1.04 - rank * 0.022) : 0;

      slots.set(item.id, {
        id: item.id,
        clusterName: name,
        rankInCluster: rank,
        macroX,
        macroY,
        macroZ,
        macroRotZ,
        macroScale,
        macroVisible,
        expandedX,
        expandedY,
        expandedZ: 0.22,
      });
    });
  });

  return { clusters, clusterByName, slots };
}

/**
 * Push non-expanded constellation piles radially outside the expanded cluster's bounding
 * rectangle plus generous world-unit clearance and back along -Z so zero overlap occurs.
 */
export function computeRecessedOffset(
  other: ConstellationCluster,
  expanded: ConstellationCluster,
): { x: number; y: number; z: number } {
  const halfW = expanded.expandedWidth * 0.5 + 6.5;
  const halfH = expanded.expandedHeight * 0.5 + 6.5;
  let dx = other.cx - expanded.cx;
  let dy = other.cy - expanded.cy;
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
    dx = 1;
    dy = 0.25;
  }
  const scaleX = halfW / Math.max(0.01, Math.abs(dx));
  const scaleY = halfH / Math.max(0.01, Math.abs(dy));
  const neededScale = Math.min(scaleX, scaleY);
  if (neededScale <= 1) {
    return { x: other.cx, y: other.cy, z: -3.2 };
  }
  return {
    x: expanded.cx + dx * neededScale,
    y: expanded.cy + dy * neededScale,
    z: -3.2,
  };
}
