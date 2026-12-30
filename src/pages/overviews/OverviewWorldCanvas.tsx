import { useEffect, useMemo, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import * as THREE from 'three';
import type {
  GalleryManifest,
  GalleryMode,
  OverviewGalleryItem,
  TimelineBasis,
} from '../../data/libraryOverviewsGallery';
import { eras } from '../../data/libraryTimeline';
import {
  buildConstellationLayout,
  computeRecessedOffset,
  type ConstellationCluster,
} from './constellationLayout';
import {
  buildTimelineLayout,
  formatTimelineYear,
  type TimelineEraBand,
  type TimelineTick,
} from './timelineLayout';
import {
  drawArchivalPlate,
  PROC_ATLAS_COLS,
  PROC_ATLAS_ROWS,
  PROC_TILE_H,
  PROC_TILE_W,
  PROC_TILES_PER_SHEET,
} from './proceduralPlate';
import {
  BACKDROP_FRAGMENT_SHADER,
  BACKDROP_VERTEX_SHADER,
  PLATE_FRAGMENT_SHADER,
  PLATE_VERTEX_SHADER,
  STAGE_FRAGMENT_SHADER,
  STAGE_VERTEX_SHADER,
} from './shaders';

const PLATE_W = 2.6667;
const PLATE_H = 1.5;
const WORLD_SPACING_X = 3.16;
const WORLD_SPACING_Y = 1.98;
const EXHIBITION_SPACING = 3.18;
const STRIP_COLS = 3;
const STRIP_ROWS = 2;

const ZOOM_LIMITS: Record<GalleryMode, { min: number; max: number; default: number }> = {
  world: { min: 3.8, max: 28, default: 8.4 },
  exhibition: { min: 4.4, max: 16, default: 5.8 },
  timeline: { min: 5.4, max: 26, default: 14.5 },
  constellations: { min: 4.4, max: 56, default: 40.5 },
};

const ERA_FULL_LABELS = new Map<string, string>([
  ...eras.map(e => [e.id as string, e.label] as [string, string]),
  ['undated', 'Undated works'],
]);

export type OverviewWorldCanvasProps = {
  items: OverviewGalleryItem[];
  allItems: OverviewGalleryItem[];
  manifest: GalleryManifest;
  mode: GalleryMode;
  timelineBasis: TimelineBasis;
  expandedConstellation: string | null;
  focusedItem: OverviewGalleryItem | null;
  slideIndex: number;
  liveStripCanvas: HTMLCanvasElement | null;
  liveStripVersion: number;
  resetSignal: number;
  zoomSignal: { delta: number; seq: number };
  timelineJumpSignal?: { u: number; seq: number };
  exhibitionStepSignal?: { delta: number; seq: number };
  onSelectItem: (item: OverviewGalleryItem) => void;
  onHoverItem: (item: OverviewGalleryItem | null) => void;
  onHoverClusterChange?: (cluster: ConstellationCluster | null) => void;
  onExpandConstellation: (name: string | null) => void;
  onCenterItemChange: (item: OverviewGalleryItem | null) => void;
  onWebglUnavailable: () => void;
};

type Bucket = {
  key: string;
  isRealAtlas: boolean;
  sheetIndex: number;
  cols: number;
  rows: number;
  mesh: THREE.InstancedMesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  itemIndices: number[]; // global index into allItemsRef
  uvRects: Float32Array;
  opacities: Float32Array;
  hovers: Float32Array;
  selecteds: Float32Array;
  accents: Float32Array;
  uvAttr: THREE.InstancedBufferAttribute;
  opacityAttr: THREE.InstancedBufferAttribute;
  hoverAttr: THREE.InstancedBufferAttribute;
  selectedAttr: THREE.InstancedBufferAttribute;
  accentAttr: THREE.InstancedBufferAttribute;
};

function hexToLinearRgb(hex: string): [number, number, number] {
  const c = new THREE.Color(hex || '#d4a843');
  return [c.r, c.g, c.b];
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Generate grid (col, row) offsets spiraling outward from (0,0) so leading captured slides fill the hero view. */
function buildSpiralSlots(count: number): { coords: Array<{ col: number; row: number }>; cols: number; rows: number } {
  if (count <= 0) return { coords: [], cols: 1, rows: 1 };
  const targetCols = Math.max(5, Math.ceil(Math.sqrt(count * 1.35)));
  const targetRows = Math.max(4, Math.ceil(count / targetCols));
  const halfC = Math.floor(targetCols / 2);
  const halfR = Math.floor(targetRows / 2);

  const candidates: Array<{ col: number; row: number; dist: number }> = [];
  for (let r = -halfR - 1; r <= halfR + 1; r++) {
    for (let c = -halfC - 1; c <= halfC + 1; c++) {
      const dist = Math.hypot(c * 0.92, r * 1.05);
      candidates.push({ col: c, row: r, dist });
    }
  }
  candidates.sort((a, b) => a.dist - b.dist || Math.abs(a.row) - Math.abs(b.row) || a.col - b.col);
  const coords = candidates.slice(0, count).map(({ col, row }) => ({ col, row }));
  let minC = 0, maxC = 0, minR = 0, maxR = 0;
  for (const pt of coords) {
    minC = Math.min(minC, pt.col);
    maxC = Math.max(maxC, pt.col);
    minR = Math.min(minR, pt.row);
    maxR = Math.max(maxR, pt.row);
  }
  return {
    coords,
    cols: Math.max(targetCols, maxC - minC + 1),
    rows: Math.max(targetRows, maxR - minR + 1),
  };
}

function uvRectForStripCell(cellIndex: number, isStrip: boolean): [number, number, number, number] {
  if (!isStrip) return [0, 0, 1, 1];
  const idx = clamp(cellIndex, 0, STRIP_COLS * STRIP_ROWS - 1);
  const col = idx % STRIP_COLS;
  const row = Math.floor(idx / STRIP_COLS);
  const padX = 0.0015;
  const padY = 0.003;
  return [
    col / STRIP_COLS + padX,
    row / STRIP_ROWS + padY,
    1 / STRIP_COLS - padX * 2,
    1 / STRIP_ROWS - padY * 2,
  ];
}

function interpolateYearAtU(u: number, bands: TimelineEraBand[]): { label: string; eraLabel: string } {
  if (!bands.length) return { label: '—', eraLabel: 'Timeline' };
  const clampedU = clamp(u, bands[0].uStart, bands[bands.length - 1].uEnd);
  const band = bands.find(b => clampedU >= b.uStart && clampedU <= b.uEnd) ?? bands[bands.length - 1];
  if (band.id === 'undated' || band.startYear === null || band.endYear === null) {
    return { label: 'Undated', eraLabel: `${band.count} works` };
  }
  const spanU = Math.max(0.0001, band.uEnd - band.uStart);
  const frac = clamp((clampedU - band.uStart) / spanU, 0, 1);
  const s = band.startYear < 0 ? band.startYear + 1 : band.startYear;
  const e = band.endYear < 0 ? band.endYear + 1 : band.endYear;
  let yr = Math.round(s + frac * (e - s));
  if (yr <= 0) yr -= 1;
  return { label: formatTimelineYear(yr), eraLabel: ERA_FULL_LABELS.get(band.id) ?? band.label };
}

export default function OverviewWorldCanvas({
  items,
  allItems,
  manifest,
  mode,
  timelineBasis,
  expandedConstellation,
  focusedItem,
  slideIndex,
  liveStripCanvas,
  liveStripVersion,
  resetSignal,
  zoomSignal,
  timelineJumpSignal,
  exhibitionStepSignal,
  onSelectItem,
  onHoverItem,
  onHoverClusterChange,
  onExpandConstellation,
  onCenterItemChange,
  onWebglUnavailable,
}: OverviewWorldCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const labelLayerRef = useRef<HTMLDivElement>(null);
  const labelElsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const rulerRef = useRef<HTMLDivElement>(null);
  const tickElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const bandElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const needleLabelRef = useRef<HTMLSpanElement>(null);
  const zoomPillRef = useRef<HTMLSpanElement>(null);
  const rulerDraggingRef = useRef(false);
  const rulerLastXRef = useRef(0);

  const callbacksRef = useRef({
    onSelectItem,
    onHoverItem,
    onHoverClusterChange,
    onExpandConstellation,
    onCenterItemChange,
    onWebglUnavailable,
  });
  callbacksRef.current = {
    onSelectItem,
    onHoverItem,
    onHoverClusterChange,
    onExpandConstellation,
    onCenterItemChange,
    onWebglUnavailable,
  };

  const propsRef = useRef({
    items,
    allItems,
    mode,
    timelineBasis,
    expandedConstellation,
    focusedItem,
    slideIndex,
    liveStripCanvas,
    liveStripVersion,
  });
  propsRef.current = {
    items,
    allItems,
    mode,
    timelineBasis,
    expandedConstellation,
    focusedItem,
    slideIndex,
    liveStripCanvas,
    liveStripVersion,
  };

  const clusters = useMemo(() => {
    if (mode !== 'constellations') return [] as ConstellationCluster[];
    return buildConstellationLayout(items).clusters;
  }, [mode, items]);

  const timelineMeta = useMemo(() => {
    if (mode !== 'timeline') return { bands: [] as TimelineEraBand[], ticks: [] as TimelineTick[] };
    const tl = buildTimelineLayout(items, timelineBasis);
    return { bands: tl.bands, ticks: tl.ticks };
  }, [mode, items, timelineBasis]);

  const lastZoomSeqRef = useRef(0);
  const lastResetRef = useRef(0);
  const lastJumpSeqRef = useRef(0);
  const lastStepSeqRef = useRef(0);
  const timelineSpanRef = useRef(36);

  const cameraStateRef = useRef({
    targetX: 0,
    targetY: 0,
    targetZ: ZOOM_LIMITS[mode].default,
    x: 0,
    y: 0,
    z: ZOOM_LIMITS[mode].default,
    velX: 0,
    velY: 0,
    exhibitionIdx: 0,
    exhibitionTarget: 0,
    timelineU: 0.48,
    timelineTargetU: 0.48,
    cosmicLerp: mode === 'timeline' ? 1 : mode === 'constellations' ? 0.78 : mode === 'exhibition' ? 0.08 : 0,
  });

  // Trigger camera reset when requested.
  useEffect(() => {
    if (resetSignal === lastResetRef.current) return;
    lastResetRef.current = resetSignal;
    const cam = cameraStateRef.current;
    cam.targetX = 0;
    cam.targetY = mode === 'constellations' ? -1.6 : 0;
    cam.targetZ = ZOOM_LIMITS[mode].default;
    cam.exhibitionTarget = 0;
    cam.timelineTargetU = 0.48;
    if (mode === 'constellations' && expandedConstellation) {
      callbacksRef.current.onExpandConstellation(null);
    }
  }, [resetSignal, mode, expandedConstellation]);

  // Trigger incremental zoom buttons.
  useEffect(() => {
    if (zoomSignal.seq === lastZoomSeqRef.current) return;
    lastZoomSeqRef.current = zoomSignal.seq;
    const cam = cameraStateRef.current;
    const lim = ZOOM_LIMITS[mode];
    const ratio = zoomSignal.delta > 0 ? 1.28 : 1 / 1.28;
    cam.targetZ = clamp(cam.targetZ * ratio, lim.min, lim.max);
    if (mode === 'constellations' && expandedConstellation && cam.targetZ > 48) {
      callbacksRef.current.onExpandConstellation(null);
    }
  }, [zoomSignal, mode, expandedConstellation]);

  // Jump timeline smoothly to a requested normalized date position [0..1].
  useEffect(() => {
    if (!timelineJumpSignal || timelineJumpSignal.seq === lastJumpSeqRef.current) return;
    lastJumpSeqRef.current = timelineJumpSignal.seq;
    cameraStateRef.current.timelineTargetU = clamp(timelineJumpSignal.u, 0, 1);
  }, [timelineJumpSignal]);

  // Step Exhibition / Timeline deck prev/next from descriptor arrows.
  useEffect(() => {
    if (!exhibitionStepSignal || exhibitionStepSignal.seq === lastStepSeqRef.current) return;
    lastStepSeqRef.current = exhibitionStepSignal.seq;
    const cam = cameraStateRef.current;
    if (mode === 'exhibition') {
      const countVis = Math.max(1, items.length);
      cam.exhibitionTarget = clamp(Math.round(cam.exhibitionTarget) + exhibitionStepSignal.delta, 0, countVis - 1);
    } else if (mode === 'timeline' && items.length > 0) {
      const tl = buildTimelineLayout(items, timelineBasis);
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < tl.items.length; i++) {
        const d = Math.abs(tl.items[i].spacedU - cam.timelineTargetU);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      const nextIdx = clamp(bestIdx + exhibitionStepSignal.delta, 0, tl.items.length - 1);
      cam.timelineTargetU = tl.items[nextIdx].spacedU;
    }
  }, [exhibitionStepSignal, mode, items, timelineBasis]);

  // Frame camera smoothly when expanding or collapsing a constellation.
  const prevExpandedRef = useRef<string | null>(null);
  useEffect(() => {
    if (mode !== 'constellations') {
      prevExpandedRef.current = null;
      return;
    }
    if (prevExpandedRef.current === expandedConstellation) return;
    prevExpandedRef.current = expandedConstellation;
    const cam = cameraStateRef.current;
    if (!expandedConstellation) {
      cam.targetX = 0;
      cam.targetY = -1.6;
      cam.targetZ = ZOOM_LIMITS.constellations.default;
      return;
    }
    const layout = buildConstellationLayout(items);
    const target = layout.clusterByName.get(expandedConstellation);
    if (target) {
      cam.targetX = target.cx;
      cam.targetY = target.cy + 0.55;
      cam.targetZ = clamp(Math.max(target.expandedWidth * 0.88, target.expandedHeight * 1.98), 10.5, 31.0);
    }
  }, [mode, expandedConstellation, items]);

  const prevModeRef = useRef<GalleryMode | null>(null);
  // Adjust default camera distance when switching spatial modes.
  useEffect(() => {
    if (prevModeRef.current === mode) return;
    prevModeRef.current = mode;
    const cam = cameraStateRef.current;
    if (mode === 'world') {
      cam.targetX = 0;
      cam.targetY = 0;
      cam.targetZ = ZOOM_LIMITS.world.default;
    } else if (mode === 'exhibition') {
      cam.targetX = 0;
      cam.targetY = 0;
      cam.targetZ = ZOOM_LIMITS.exhibition.default;
      const idx = focusedItem ? Math.max(0, items.findIndex(it => it.id === focusedItem.id)) : Math.round(cam.exhibitionTarget);
      cam.exhibitionTarget = clamp(idx, 0, Math.max(0, items.length - 1));
    } else if (mode === 'timeline') {
      cam.targetY = 0;
      cam.targetZ = ZOOM_LIMITS.timeline.default;
      if (focusedItem) {
        const tl = buildTimelineLayout(items, timelineBasis);
        const entry = tl.byId.get(focusedItem.id);
        if (entry) cam.timelineTargetU = entry.anchorU;
      }
    } else {
      cam.targetX = 0;
      cam.targetY = -1.6;
      cam.targetZ = ZOOM_LIMITS.constellations.default;
    }
  }, [mode, focusedItem, items, timelineBasis]);

  // Sync Stage slide transitions cleanly via a lightweight ref.
  const stageRef = useRef<{
    currentItemId: string | null;
    loadHero: (item: OverviewGalleryItem | null) => void;
    setSlide: (idx: number) => void;
    applyLiveCanvas: (canvas: HTMLCanvasElement | null) => void;
  }>({
    currentItemId: null,
    loadHero: () => {},
    setSlide: () => {},
    applyLiveCanvas: () => {},
  });

  useEffect(() => {
    if (focusedItem?.id !== stageRef.current.currentItemId) {
      stageRef.current.currentItemId = focusedItem?.id ?? null;
      stageRef.current.loadHero(focusedItem);
    }
  }, [focusedItem]);

  useEffect(() => {
    stageRef.current.setSlide(slideIndex);
  }, [slideIndex, focusedItem?.id]);

  useEffect(() => {
    if (liveStripVersion > 0 && liveStripCanvas) {
      stageRef.current.applyLiveCanvas(liveStripCanvas);
    }
  }, [liveStripCanvas, liveStripVersion]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      });
    } catch {
      callbacksRef.current.onWebglUnavailable();
      return;
    }

    const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const baseDpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(baseDpr);
    renderer.setSize(host.clientWidth || window.innerWidth, host.clientHeight || window.innerHeight, false);
    renderer.setClearColor(0x09090f, 1);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.className = 'overview-webgl-canvas';
    renderer.domElement.setAttribute('aria-hidden', 'true');
    host.appendChild(renderer.domElement);

    const onContextLost = (event: Event) => {
      event.preventDefault();
      callbacksRef.current.onWebglUnavailable();
    };
    renderer.domElement.addEventListener('webglcontextlost', onContextLost);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(
      42,
      (host.clientWidth || window.innerWidth) / Math.max(1, host.clientHeight || window.innerHeight),
      0.1,
      180,
    );
    camera.position.set(0, 0, cameraStateRef.current.z);

    // 1. Ambient / Cosmic Backdrop Quad
    const backdropScene = new THREE.Scene();
    const backdropCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const backdropUniforms = {
      uResolution: { value: new THREE.Vector2(host.clientWidth || window.innerWidth, host.clientHeight || window.innerHeight) },
      uMouse: { value: new THREE.Vector2(0.5, 0.5) },
      uAccent: { value: new THREE.Color('#d4a843') },
      uTime: { value: 0 },
      uStageFocus: { value: 0 },
      uCosmic: { value: cameraStateRef.current.cosmicLerp },
      uParallax: { value: new THREE.Vector2(0, 0) },
    };
    const backdropGeo = new THREE.PlaneGeometry(2, 2);
    const backdropMat = new THREE.ShaderMaterial({
      vertexShader: BACKDROP_VERTEX_SHADER,
      fragmentShader: BACKDROP_FRAGMENT_SHADER,
      uniforms: backdropUniforms,
      depthWrite: false,
      depthTest: false,
    });
    backdropScene.add(new THREE.Mesh(backdropGeo, backdropMat));

    // Shared 16:9 Plate Geometry
    const plateGeo = new THREE.PlaneGeometry(PLATE_W, PLATE_H, 1, 1);
    const textureLoader = new THREE.TextureLoader();
    textureLoader.setCrossOrigin('anonymous');

    const blankData = new Uint8Array([14, 13, 21, 255]);
    const blankTex = new THREE.DataTexture(blankData, 1, 1, THREE.RGBAFormat);
    blankTex.flipY = false;
    blankTex.colorSpace = THREE.SRGBColorSpace;
    blankTex.needsUpdate = true;

    // 2. Partition allItems into InstancedMesh buckets: real atlas sheets + procedural fallback sheets.
    const sourceItems = propsRef.current.allItems;
    const realGroups = new Map<number, number[]>();
    const uncapturedIndices: number[] = [];

    sourceItems.forEach((item, idx) => {
      if (item.captured && item.sheet !== undefined && item.tile !== undefined && manifest.sheets[item.sheet]) {
        const list = realGroups.get(item.sheet) ?? [];
        list.push(idx);
        realGroups.set(item.sheet, list);
      } else {
        uncapturedIndices.push(idx);
      }
    });

    const buckets: Bucket[] = [];
    const disposableTextures: THREE.Texture[] = [blankTex];
    const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());

    const createBucket = (
      key: string,
      isRealAtlas: boolean,
      sheetIndex: number,
      cols: number,
      rows: number,
      itemIndices: number[],
      texture: THREE.Texture,
    ): Bucket => {
      const count = itemIndices.length;
      const uvRects = new Float32Array(count * 4);
      const opacities = new Float32Array(count);
      const hovers = new Float32Array(count);
      const selecteds = new Float32Array(count);
      const accents = new Float32Array(count * 3);

      const uvAttr = new THREE.InstancedBufferAttribute(uvRects, 4);
      const opacityAttr = new THREE.InstancedBufferAttribute(opacities, 1);
      const hoverAttr = new THREE.InstancedBufferAttribute(hovers, 1);
      const selectedAttr = new THREE.InstancedBufferAttribute(selecteds, 1);
      const accentAttr = new THREE.InstancedBufferAttribute(accents, 3);

      const geo = plateGeo.clone();
      geo.setAttribute('aUvRect', uvAttr);
      geo.setAttribute('aOpacity', opacityAttr);
      geo.setAttribute('aHover', hoverAttr);
      geo.setAttribute('aSelected', selectedAttr);
      geo.setAttribute('aAccent', accentAttr);

      const mat = new THREE.ShaderMaterial({
        vertexShader: PLATE_VERTEX_SHADER,
        fragmentShader: PLATE_FRAGMENT_SHADER,
        uniforms: {
          uMap: { value: texture },
          uCurvature: { value: 0.22 },
          uVelocity: { value: new THREE.Vector2(0, 0) },
          uMouse: { value: new THREE.Vector2(0.5, 0.5) },
          uDim: { value: 1 },
          uHasRealArt: { value: isRealAtlas ? 1 : 0 },
          uCamZ: { value: cameraStateRef.current.z },
          uTime: { value: 0 },
        },
        transparent: true,
        depthWrite: true,
      });

      const mesh = new THREE.InstancedMesh(geo, mat, count);
      mesh.frustumCulled = false;

      itemIndices.forEach((globalIdx, localIdx) => {
        const item = sourceItems[globalIdx];
        const tile = isRealAtlas ? (item.tile ?? 0) : localIdx;
        const col = tile % cols;
        const row = Math.floor(tile / cols);
        const padX = 0.0008;
        const padY = 0.0014;
        uvRects[localIdx * 4 + 0] = col / cols + padX;
        uvRects[localIdx * 4 + 1] = row / rows + padY;
        uvRects[localIdx * 4 + 2] = 1 / cols - padX * 2;
        uvRects[localIdx * 4 + 3] = 1 / rows - padY * 2;
        opacities[localIdx] = 1;
        const [r, g, b] = hexToLinearRgb(item.palette[0]);
        accents[localIdx * 3 + 0] = r;
        accents[localIdx * 3 + 1] = g;
        accents[localIdx * 3 + 2] = b;
      });
      uvAttr.needsUpdate = true;
      opacityAttr.needsUpdate = true;
      accentAttr.needsUpdate = true;
      scene.add(mesh);

      return {
        key,
        isRealAtlas,
        sheetIndex,
        cols,
        rows,
        mesh,
        itemIndices,
        uvRects,
        opacities,
        hovers,
        selecteds,
        accents,
        uvAttr,
        opacityAttr,
        hoverAttr,
        selectedAttr,
        accentAttr,
      };
    };

    const atlasTexMap = new Map<number, { tex: THREE.Texture; cols: number; rows: number }>();
    for (const [sheetIdx, itemIndices] of realGroups.entries()) {
      const sheet = manifest.sheets[sheetIdx];
      const bucket = createBucket(`atlas-${sheetIdx}`, true, sheetIdx, sheet.cols, sheet.rows, itemIndices, blankTex);
      buckets.push(bucket);

      const loadSheet = (url: string, fallbackUrl?: string) => {
        textureLoader.load(
          url,
          tex => {
            tex.flipY = false;
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.anisotropy = maxAniso;
            tex.minFilter = THREE.LinearMipmapLinearFilter;
            tex.magFilter = THREE.LinearFilter;
            tex.needsUpdate = true;
            disposableTextures.push(tex);
            bucket.mesh.material.uniforms.uMap.value = tex;
            atlasTexMap.set(sheetIdx, { tex, cols: sheet.cols, rows: sheet.rows });
          },
          undefined,
          () => {
            if (fallbackUrl) loadSheet(fallbackUrl);
          },
        );
      };
      loadSheet(sheet.file, sheet.r2Url);
    }

    const procQueue: Array<{
      ctx: CanvasRenderingContext2D;
      tex: THREE.CanvasTexture;
      item: OverviewGalleryItem;
      localIdx: number;
    }> = [];

    for (let start = 0; start < uncapturedIndices.length; start += PROC_TILES_PER_SHEET) {
      const slice = uncapturedIndices.slice(start, start + PROC_TILES_PER_SHEET);
      const canvasEl = document.createElement('canvas');
      canvasEl.width = PROC_ATLAS_COLS * PROC_TILE_W;
      canvasEl.height = PROC_ATLAS_ROWS * PROC_TILE_H;
      const ctx = canvasEl.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#09090f';
        ctx.fillRect(0, 0, canvasEl.width, canvasEl.height);
      }
      const tex = new THREE.CanvasTexture(canvasEl);
      tex.flipY = false;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      disposableTextures.push(tex);

      const sheetIdx = Math.floor(start / PROC_TILES_PER_SHEET);
      buckets.push(createBucket(`proc-${sheetIdx}`, false, sheetIdx, PROC_ATLAS_COLS, PROC_ATLAS_ROWS, slice, tex));
      if (ctx) {
        slice.forEach((globalIdx, localIdx) => {
          procQueue.push({ ctx, tex, item: sourceItems[globalIdx], localIdx });
        });
      }
    }

    // Live spring state per source item
    const count = sourceItems.length;
    const posX = new Float32Array(count);
    const posY = new Float32Array(count);
    const posZ = new Float32Array(count);
    const rotY = new Float32Array(count);
    const rotZ = new Float32Array(count);
    const scaleArr = new Float32Array(count);
    const hoverLerp = new Float32Array(count);
    const opLerp = new Float32Array(count);
    const itemIdToGlobal = new Map<string, number>();

    const initialSpiral = buildSpiralSlots(count);
    sourceItems.forEach((item, i) => {
      itemIdToGlobal.set(item.id, i);
      const slot = initialSpiral.coords[i] ?? { col: 0, row: 0 };
      const stagger = Math.abs(slot.row) % 2 === 1 ? WORLD_SPACING_X * 0.45 : 0;
      posX[i] = slot.col * WORLD_SPACING_X + stagger;
      posY[i] = -slot.row * WORLD_SPACING_Y;
      posZ[i] = 0;
      scaleArr[i] = 1;
      opLerp[i] = 1;
    });

    // 3. Elevated Focal Stage Plate
    const stageGeo = new THREE.PlaneGeometry(PLATE_W, PLATE_H, 1, 1);
    const stageUniforms = {
      uTexA: { value: blankTex as THREE.Texture },
      uTexB: { value: blankTex as THREE.Texture },
      uUvRectA: { value: new THREE.Vector4(0, 0, 1, 1) },
      uUvRectB: { value: new THREE.Vector4(0, 0, 1, 1) },
      uMix: { value: 1 },
      uDir: { value: 1 },
      uOpacity: { value: 0 },
      uTilt: { value: new THREE.Vector2(0, 0) },
      uMouse: { value: new THREE.Vector2(0.5, 0.5) },
      uAccent: { value: new THREE.Color('#d4a843') },
    };
    const stageMat = new THREE.ShaderMaterial({
      vertexShader: STAGE_VERTEX_SHADER,
      fragmentShader: STAGE_FRAGMENT_SHADER,
      uniforms: stageUniforms,
      transparent: true,
      depthTest: false,
    });
    const stageMesh = new THREE.Mesh(stageGeo, stageMat);
    stageMesh.renderOrder = 20;
    stageMesh.visible = false;
    scene.add(stageMesh);

    const stageState = {
      item: null as OverviewGalleryItem | null,
      fallbackTex: null as THREE.Texture | null,
      heroTex: null as THREE.Texture | null,
      stripTex: null as THREE.Texture | null,
      hasStrip: false,
      activeSlide: 0,
      opacity: 0,
      mix: 1,
      dir: 1,
      loadToken: 0,
    };

    const setStageTexture = (tex: THREE.Texture, cellIdx: number, isStrip: boolean, instant = false) => {
      const rect = uvRectForStripCell(cellIdx, isStrip);
      if (instant) {
        stageUniforms.uTexA.value = tex;
        stageUniforms.uTexB.value = tex;
        stageUniforms.uUvRectA.value.set(...rect);
        stageUniforms.uUvRectB.value.set(...rect);
        stageState.mix = 1;
        stageUniforms.uMix.value = 1;
      } else {
        stageUniforms.uTexA.value = stageUniforms.uTexB.value;
        stageUniforms.uUvRectA.value.copy(stageUniforms.uUvRectB.value);
        stageUniforms.uTexB.value = tex;
        stageUniforms.uUvRectB.value.set(...rect);
        stageState.mix = 0;
        stageUniforms.uMix.value = 0;
      }
    };

    stageRef.current.loadHero = item => {
      stageState.loadToken++;
      const token = stageState.loadToken;
      stageState.item = item;
      stageState.hasStrip = false;
      stageState.activeSlide = propsRef.current.slideIndex || 0;
      stageState.heroTex = null;
      stageState.stripTex = null;
      if (!item) return;

      const loadedAtlas =
        item.captured && item.sheet !== undefined && item.tile !== undefined
          ? atlasTexMap.get(item.sheet)
          : undefined;
      if (loadedAtlas && item.tile !== undefined) {
        const col = item.tile % loadedAtlas.cols;
        const row = Math.floor(item.tile / loadedAtlas.cols);
        const padX = 0.0008;
        const padY = 0.0014;
        stageUniforms.uTexA.value = loadedAtlas.tex;
        stageUniforms.uTexB.value = loadedAtlas.tex;
        stageUniforms.uUvRectA.value.set(
          col / loadedAtlas.cols + padX,
          row / loadedAtlas.rows + padY,
          1 / loadedAtlas.cols - padX * 2,
          1 / loadedAtlas.rows - padY * 2,
        );
        stageUniforms.uUvRectB.value.copy(stageUniforms.uUvRectA.value);
        stageState.mix = 1;
        stageUniforms.uMix.value = 1;
      } else {
        const fallbackCanvas = document.createElement('canvas');
        fallbackCanvas.width = 960;
        fallbackCanvas.height = 540;
        const fctx = fallbackCanvas.getContext('2d');
        if (fctx) drawArchivalPlate(fctx, item, 0, 0, 960, 540);
        const fallbackTex = new THREE.CanvasTexture(fallbackCanvas);
        fallbackTex.flipY = false;
        fallbackTex.colorSpace = THREE.SRGBColorSpace;
        fallbackTex.anisotropy = maxAniso;
        if (stageState.fallbackTex) stageState.fallbackTex.dispose();
        stageState.fallbackTex = fallbackTex;
        setStageTexture(fallbackTex, 0, false, true);
      }

      if (item.heroUrl) {
        textureLoader.load(item.heroUrl, tex => {
          if (token !== stageState.loadToken) {
            tex.dispose();
            return;
          }
          tex.flipY = false;
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.anisotropy = maxAniso;
          stageState.heroTex = tex;
          if (!stageState.hasStrip && stageState.activeSlide === 0) {
            setStageTexture(tex, 0, false, false);
          }
        });
      }
      if (item.stripUrl) {
        textureLoader.load(item.stripUrl, tex => {
          if (token !== stageState.loadToken) {
            tex.dispose();
            return;
          }
          tex.flipY = false;
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.anisotropy = maxAniso;
          stageState.stripTex = tex;
          stageState.hasStrip = true;
          if (stageState.activeSlide > 0 || !stageState.heroTex) {
            setStageTexture(tex, stageState.activeSlide, true, false);
          }
        });
      }
    };

    stageRef.current.setSlide = idx => {
      const next = Math.max(0, idx);
      stageState.dir = next >= stageState.activeSlide ? 1 : -1;
      stageUniforms.uDir.value = stageState.dir;
      stageState.activeSlide = next;
      if (next === 0 && stageState.heroTex) {
        setStageTexture(stageState.heroTex, 0, false, false);
      } else if (stageState.hasStrip && stageState.stripTex) {
        setStageTexture(stageState.stripTex, next, true, false);
      }
    };

    stageRef.current.applyLiveCanvas = canvasEl => {
      if (!canvasEl || !stageState.item) return;
      if (!stageState.stripTex || !(stageState.stripTex instanceof THREE.CanvasTexture)) {
        const tex = new THREE.CanvasTexture(canvasEl);
        tex.flipY = false;
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = maxAniso;
        stageState.stripTex = tex;
      } else {
        stageState.stripTex.needsUpdate = true;
      }
      stageState.hasStrip = true;
      if (stageState.activeSlide > 0 || !stageState.heroTex) {
        setStageTexture(stageState.stripTex, stageState.activeSlide, true, stageState.activeSlide === 0);
      }
    };

    if (propsRef.current.focusedItem) {
      stageRef.current.currentItemId = propsRef.current.focusedItem.id;
      stageRef.current.loadHero(propsRef.current.focusedItem);
    }

    // 4. Interaction State (drag pan/scrub, universal wheel zoom, raycast pick)
    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2(-2, -2);
    const mouseTarget = new THREE.Vector2(0.5, 0.5);
    const mouseSmooth = new THREE.Vector2(0.5, 0.5);
    const targetAccent = new THREE.Color('#d4a843');
    const smoothAccent = new THREE.Color('#d4a843');
    let hoveredGlobalIdx = -1;
    let hoveredClusterName: string | null = null;
    let dragging = false;
    let movedDist = 0;
    let lastX = 0;
    let lastY = 0;

    // Cache layout snapshots when items/mode/basis change so frame loop avoids redundant work.
    let cachedKey = '';
    let activeOrderMap = new Map<string, number>();
    let spiralCache = buildSpiralSlots(0);
    let constellationCache = buildConstellationLayout([]);
    let timelineCache = buildTimelineLayout([], 'content');

    const canvas = renderer.domElement;
    let pointerDownIdx = -1;

    const pickAtPointer = (): number => {
      if (pointerNdc.x < -1 || pointerNdc.x > 1 || pointerNdc.y < -1 || pointerNdc.y > 1) return -1;
      raycaster.setFromCamera(pointerNdc, camera);
      let bestDist = Infinity;
      let bestIdx = -1;
      for (const bucket of buckets) {
        const hits = raycaster.intersectObject(bucket.mesh, false);
        for (const hit of hits) {
          if (hit.instanceId === undefined) continue;
          const g = bucket.itemIndices[hit.instanceId];
          if (opLerp[g] < 0.25 || scaleArr[g] < 0.1) continue;
          if (hit.distance < bestDist) {
            bestDist = hit.distance;
            bestIdx = g;
          }
        }
      }
      return bestIdx;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (propsRef.current.focusedItem) return;
      const rect = canvas.getBoundingClientRect();
      const nx = (e.clientX - rect.left) / Math.max(1, rect.width);
      const ny = (e.clientY - rect.top) / Math.max(1, rect.height);
      pointerNdc.set(nx * 2 - 1, -(ny * 2 - 1));
      const picked = pickAtPointer();
      pointerDownIdx = picked >= 0 ? picked : hoveredGlobalIdx;
      dragging = true;
      movedDist = 0;
      lastX = e.clientX;
      lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    };

    const onPointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      const nx = (e.clientX - rect.left) / Math.max(1, rect.width);
      const ny = (e.clientY - rect.top) / Math.max(1, rect.height);
      mouseTarget.set(nx, 1 - ny);
      pointerNdc.set(nx * 2 - 1, -(ny * 2 - 1));

      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      movedDist += Math.hypot(dx, dy);
      lastX = e.clientX;
      lastY = e.clientY;
      const cam = cameraStateRef.current;
      const curMode = propsRef.current.mode;
      if (curMode === 'exhibition') {
        const countVis = Math.max(1, propsRef.current.items.length);
        cam.exhibitionTarget = clamp(cam.exhibitionTarget - dx * 0.0085, 0, countVis - 1);
      } else if (curMode === 'timeline') {
        const spanW = Math.max(8, timelineSpanRef.current);
        cam.timelineTargetU = clamp(cam.timelineTargetU - (dx * cam.z * 0.00155) / spanW, 0, 1);
      } else {
        const factor = cam.z * 0.00145;
        cam.targetX -= dx * factor;
        cam.targetY += dy * factor;
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      if (movedDist >= 7 || propsRef.current.focusedItem) {
        pointerDownIdx = -1;
        return;
      }

      const rect = canvas.getBoundingClientRect();
      const nx = (e.clientX - rect.left) / Math.max(1, rect.width);
      const ny = (e.clientY - rect.top) / Math.max(1, rect.height);
      pointerNdc.set(nx * 2 - 1, -(ny * 2 - 1));
      const freshPick = pickAtPointer();
      const clickedIdx = freshPick >= 0 ? freshPick : hoveredGlobalIdx >= 0 ? hoveredGlobalIdx : pointerDownIdx;
      pointerDownIdx = -1;

      const curMode = propsRef.current.mode;
      const expanded = propsRef.current.expandedConstellation;
      if (curMode === 'constellations') {
        if (clickedIdx < 0) {
          if (expanded) callbacksRef.current.onExpandConstellation(null);
          return;
        }
        const chosen = sourceItems[clickedIdx];
        if (!chosen) return;
        const clusterName = chosen.constellation || chosen.collection;
        if (!expanded || clusterName !== expanded) {
          callbacksRef.current.onExpandConstellation(clusterName);
        } else {
          callbacksRef.current.onSelectItem(chosen);
        }
        return;
      }

      if (clickedIdx >= 0) {
        const chosen = sourceItems[clickedIdx];
        if (chosen) callbacksRef.current.onSelectItem(chosen);
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (propsRef.current.focusedItem) return;
      e.preventDefault();
      const cam = cameraStateRef.current;
      const curMode = propsRef.current.mode;
      const unitScale = e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? 240 : 1;
      const ndx = clamp(e.deltaX * unitScale, -180, 180);
      const ndy = clamp(e.deltaY * unitScale, -180, 180);

      // Horizontal trackpad scroll (or Shift+wheel) scrubs/pans laterally.
      if (Math.abs(ndx) > Math.abs(ndy) && !e.ctrlKey && !e.metaKey) {
        if (curMode === 'exhibition') {
          const countVis = Math.max(1, propsRef.current.items.length);
          cam.exhibitionTarget = clamp(cam.exhibitionTarget + ndx * 0.0034, 0, countVis - 1);
        } else if (curMode === 'timeline') {
          const spanW = Math.max(8, timelineSpanRef.current);
          cam.timelineTargetU = clamp(cam.timelineTargetU + (ndx * 0.032) / spanW, 0, 1);
        } else {
          cam.targetX += ndx * cam.z * 0.0014;
        }
        return;
      }

      // Vertical mouse scroll ALWAYS zooms in and out smoothly across all 4 modes.
      const lim = ZOOM_LIMITS[curMode];
      const nextZ = clamp(cam.targetZ * Math.exp(ndy * 0.00145), lim.min, lim.max);
      cam.targetZ = nextZ;
      if (curMode === 'constellations' && propsRef.current.expandedConstellation && nextZ > 48.0) {
        callbacksRef.current.onExpandConstellation(null);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (propsRef.current.focusedItem) return;
      if (e.target instanceof HTMLElement && e.target.closest('input,select,textarea,button,a')) return;
      const cam = cameraStateRef.current;
      const curMode = propsRef.current.mode;
      if (curMode === 'exhibition') {
        const countVis = Math.max(1, propsRef.current.items.length);
        if (e.key === 'ArrowRight') cam.exhibitionTarget = Math.min(countVis - 1, Math.round(cam.exhibitionTarget) + 1);
        else if (e.key === 'ArrowLeft') cam.exhibitionTarget = Math.max(0, Math.round(cam.exhibitionTarget) - 1);
        else if (e.key === 'Enter' && propsRef.current.items[Math.round(cam.exhibitionTarget)]) {
          callbacksRef.current.onSelectItem(propsRef.current.items[Math.round(cam.exhibitionTarget)]);
        }
        return;
      }
      if (curMode === 'timeline') {
        const stepU = Math.min(0.08, 6 / Math.max(12, timelineSpanRef.current));
        if (e.key === 'ArrowRight') cam.timelineTargetU = clamp(cam.timelineTargetU + stepU, 0, 1);
        else if (e.key === 'ArrowLeft') cam.timelineTargetU = clamp(cam.timelineTargetU - stepU, 0, 1);
        else if (e.key === 'ArrowUp') cam.targetZ = clamp(cam.targetZ * 0.85, ZOOM_LIMITS.timeline.min, ZOOM_LIMITS.timeline.max);
        else if (e.key === 'ArrowDown') cam.targetZ = clamp(cam.targetZ * 1.18, ZOOM_LIMITS.timeline.min, ZOOM_LIMITS.timeline.max);
        return;
      }
      const step = curMode === 'constellations' ? 3.5 : 2.1;
      if (e.key === 'ArrowRight') cam.targetX += step;
      else if (e.key === 'ArrowLeft') cam.targetX -= step;
      else if (e.key === 'ArrowUp') cam.targetY += step;
      else if (e.key === 'ArrowDown') cam.targetY -= step;
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKeyDown);

    const resize = () => {
      const w = host.clientWidth || window.innerWidth;
      const h = Math.max(1, host.clientHeight || window.innerHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      backdropUniforms.uResolution.value.set(w, h);
    };
    const resizeObs = new ResizeObserver(resize);
    resizeObs.observe(host);

    // 5. Render Loop (plain rAF + performance.now())
    const dummy = new THREE.Object3D();
    const projVec = new THREE.Vector3();
    let rafId = 0;
    let lastNow = performance.now();
    let elapsed = 0;
    let stageFocusLerp = 0;
    let dimLerp = 1;
    let lastHoveredReported = -1;
    let lastClusterReported: string | null = null;
    let lastCenterReportedId: string | null = null;

    const animate = () => {
      const now = performance.now();
      const dt = Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
      lastNow = now;
      elapsed += dt;

      if (procQueue.length > 0) {
        const dirty = new Set<THREE.CanvasTexture>();
        const budget = Math.min(6, procQueue.length);
        for (let i = 0; i < budget; i++) {
          const job = procQueue.shift()!;
          const col = job.localIdx % PROC_ATLAS_COLS;
          const row = Math.floor(job.localIdx / PROC_ATLAS_COLS);
          drawArchivalPlate(job.ctx, job.item, col * PROC_TILE_W, row * PROC_TILE_H, PROC_TILE_W, PROC_TILE_H);
          dirty.add(job.tex);
        }
        dirty.forEach(t => {
          t.needsUpdate = true;
        });
      }

      const {
        items: visItems,
        mode: curMode,
        timelineBasis: curBasis,
        expandedConstellation: curExpanded,
        focusedItem: curFocused,
      } = propsRef.current;

      const layoutKey = `${curMode}|${curBasis}|${visItems.length}|${visItems[0]?.id ?? ''}|${visItems[visItems.length - 1]?.id ?? ''}`;
      if (layoutKey !== cachedKey) {
        cachedKey = layoutKey;
        activeOrderMap = new Map(visItems.map((it, idx) => [it.id, idx]));
        spiralCache = buildSpiralSlots(visItems.length);
        constellationCache = curMode === 'constellations' ? buildConstellationLayout(visItems) : { clusters: [], clusterByName: new Map(), slots: new Map() };
        timelineCache = curMode === 'timeline' ? buildTimelineLayout(visItems, curBasis) : { basis: curBasis, items: [], byId: new Map(), bands: [], ticks: [], datedCount: 0, undatedCount: 0 };
      }

      const cam = cameraStateRef.current;
      const lerpRate = prefersReduced ? 1 : 1 - Math.exp(-8.5 * dt);
      const prevX = cam.x;
      const prevY = cam.y;

      cam.z += (cam.targetZ - cam.z) * lerpRate;
      cam.exhibitionIdx += (cam.exhibitionTarget - cam.exhibitionIdx) * lerpRate;
      cam.timelineU += (cam.timelineTargetU - cam.timelineU) * lerpRate;

      // Timeline macro -> micro span interpolation locks focal date dead-center while zooming!
      const zoomT = clamp((22.0 - cam.z) / (22.0 - 5.8), 0, 1);
      const macroSpanW = Math.max(26, Math.min(44, timelineCache.bands.length * 4.4));
      const microSpanW = Math.max(macroSpanW, timelineCache.items.length * 3.12);
      const spanW = curMode === 'timeline'
        ? macroSpanW * Math.pow(microSpanW / macroSpanW, Math.pow(zoomT, 1.35))
        : macroSpanW;
      timelineSpanRef.current = spanW;

      if (curMode === 'timeline') {
        cam.targetX = (cam.timelineTargetU - 0.5) * spanW;
        cam.targetY = 0;
        cam.x = (cam.timelineU - 0.5) * spanW;
        cam.y = 0;
      } else {
        cam.x += (cam.targetX - cam.x) * lerpRate;
        cam.y += (cam.targetY - cam.y) * lerpRate;
      }

      cam.velX = (cam.x - prevX) / dt;
      cam.velY = (cam.y - prevY) / dt;
      camera.position.set(cam.x, cam.y, cam.z);

      mouseSmooth.lerp(mouseTarget, lerpRate);
      smoothAccent.lerp(targetAccent, 1 - Math.exp(-4.5 * dt));

      const focusTarget = curFocused ? 1 : 0;
      stageFocusLerp += (focusTarget - stageFocusLerp) * (prefersReduced ? 1 : 1 - Math.exp(-7 * dt));
      dimLerp += ((curFocused ? 0.14 : 1) - dimLerp) * (prefersReduced ? 1 : 1 - Math.exp(-7 * dt));

      const cosmicTarget = curMode === 'timeline' ? 1.0 : curMode === 'constellations' ? 0.78 : curMode === 'exhibition' ? 0.08 : 0.0;
      cam.cosmicLerp += (cosmicTarget - cam.cosmicLerp) * (prefersReduced ? 1 : 1 - Math.exp(-4.5 * dt));

      backdropUniforms.uTime.value = elapsed;
      backdropUniforms.uMouse.value.copy(mouseSmooth);
      backdropUniforms.uAccent.value.copy(smoothAccent);
      backdropUniforms.uStageFocus.value = stageFocusLerp;
      backdropUniforms.uCosmic.value = cam.cosmicLerp;
      backdropUniforms.uParallax.value.set(cam.x * 0.015, cam.y * 0.015);

      const worldW = spiralCache.cols * WORLD_SPACING_X;
      const worldH = spiralCache.rows * WORLD_SPACING_Y;
      const curCurvature = curMode === 'world' ? 0.24 : 0.0;

      const spreadMix = THREE.MathUtils.smoothstep(zoomT, 0.12, 0.86);
      const pileMix = 1 - spreadMix;
      const visibleHalfW = Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5)) * cam.z * camera.aspect + 9.0;

      const expandedCluster = curMode === 'constellations' && curExpanded
        ? constellationCache.clusterByName.get(curExpanded) ?? null
        : null;

      // Update spring transforms for all source items & track center item in Exhibition / Timeline.
      const matRate = prefersReduced ? 1 : 1 - Math.exp(-9 * dt);
      let timelineBestDist = Infinity;
      let timelineBestRank = Infinity;
      let timelineBestItem: OverviewGalleryItem | null = null;

      for (let i = 0; i < count; i++) {
        const item = sourceItems[i];
        const visIdx = activeOrderMap.get(item.id);
        let tx = posX[i];
        let ty = posY[i];
        let tz = -5.5;
        let trY = 0;
        let trZ = 0;
        let tScale = 0;
        let tOp = 0;

        if (visIdx !== undefined) {
          if (curMode === 'world') {
            const slot = spiralCache.coords[visIdx] ?? { col: 0, row: 0 };
            const stagger = Math.abs(slot.row) % 2 === 1 ? WORLD_SPACING_X * 0.45 : 0;
            let rawX = slot.col * WORLD_SPACING_X + stagger;
            let rawY = -slot.row * WORLD_SPACING_Y;
            if (worldW > WORLD_SPACING_X * 4) {
              rawX = cam.x + ((((rawX - cam.x + worldW * 0.5) % worldW) + worldW) % worldW) - worldW * 0.5;
            }
            if (worldH > WORLD_SPACING_Y * 4) {
              rawY = cam.y + ((((rawY - cam.y + worldH * 0.5) % worldH) + worldH) % worldH) - worldH * 0.5;
            }
            if (Math.abs(rawX - posX[i]) > worldW * 0.45) posX[i] = rawX;
            if (Math.abs(rawY - posY[i]) > worldH * 0.45) posY[i] = rawY;
            tx = rawX;
            ty = rawY;
            tz = 0;
            tScale = 1;
            tOp = 1;
          } else if (curMode === 'exhibition') {
            const rel = visIdx - cam.exhibitionIdx;
            tx = cam.x + rel * EXHIBITION_SPACING;
            ty = cam.y + 0.38;
            tz = -Math.min(4.8, Math.abs(rel) * 0.62);
            trY = clamp(-rel * 0.16, -0.46, 0.46);
            tScale = Math.abs(rel) < 0.5 ? 1.12 : Math.max(0.76, 1 - Math.abs(rel) * 0.08);
            tOp = Math.max(0, 1 - Math.max(0, Math.abs(rel) - 3.6) * 0.55);
          } else if (curMode === 'timeline') {
            const tl = timelineCache.byId.get(item.id);
            if (tl) {
              const effU = tl.anchorU + (tl.spacedU - tl.anchorU) * spreadMix;
              const rawX = (effU - 0.5) * spanW;
              const distFromCam = Math.abs(rawX - cam.x);
              tx = rawX;
              ty = 0.68 + tl.macroJitterY * pileMix;

              const hiddenByPile = pileMix > 0.55 && tl.stackRank >= 6;
              const offscreen = distFromCam > visibleHalfW;
              if (offscreen || hiddenByPile) {
                tz = -4.0 - tl.stackRank * 0.08;
                tScale = 0;
                tOp = 0;
              } else {
                const pileZ = -tl.stackRank * 0.048;
                const microZ = -Math.min(3.6, distFromCam * 0.14);
                tz = pileZ * pileMix + microZ * spreadMix;
                trY = clamp(-(rawX - cam.x) * 0.042 * spreadMix, -0.38, 0.38);
                trZ = tl.macroTiltZ * pileMix;
                const macroScale = Math.max(0.68, 0.84 - tl.stackRank * 0.015);
                const microScale = distFromCam < 1.5 ? 1.0 : Math.max(0.8, 0.94 - distFromCam * 0.025);
                tScale = macroScale * pileMix + microScale * spreadMix;
                tOp = 1;

                if (distFromCam < timelineBestDist - 0.001 || (Math.abs(distFromCam - timelineBestDist) < 0.001 && tl.stackRank < timelineBestRank)) {
                  timelineBestDist = distFromCam;
                  timelineBestRank = tl.stackRank;
                  timelineBestItem = tl.item;
                }
              }
            }
          } else {
            // Constellations mode: piled stacks at macro, expanded grid on click with radial recession.
            const slot = constellationCache.slots.get(item.id);
            if (slot) {
              const cluster = constellationCache.clusterByName.get(slot.clusterName);
              if (expandedCluster && cluster) {
                if (slot.clusterName === expandedCluster.name) {
                  tx = slot.expandedX;
                  ty = slot.expandedY;
                  tz = slot.expandedZ;
                  trZ = 0;
                  tScale = 1;
                  tOp = 1;
                } else {
                  const rec = computeRecessedOffset(cluster, expandedCluster);
                  const dx = slot.macroX - cluster.cx;
                  const dy = slot.macroY - cluster.cy;
                  const dz = slot.macroZ - 0.28;
                  tx = rec.x + dx;
                  ty = rec.y + dy;
                  tz = rec.z + dz;
                  trZ = slot.macroRotZ;
                  tScale = slot.macroVisible ? slot.macroScale * 0.88 : 0;
                  tOp = slot.macroVisible ? 0.28 : 0;
                }
              } else {
                const isHoverPile = !expandedCluster && hoveredClusterName === slot.clusterName;
                const fanBoost = isHoverPile ? 1.28 : 1.0;
                tx = cluster ? cluster.cx + (slot.macroX - cluster.cx) * fanBoost : slot.macroX;
                ty = cluster ? cluster.cy + (slot.macroY - cluster.cy) * (isHoverPile ? 1.22 : 1.0) : slot.macroY;
                tz = slot.macroZ + (isHoverPile && slot.rankInCluster === 0 ? 0.14 : 0);
                trZ = slot.macroRotZ * fanBoost;
                tScale = slot.macroVisible ? slot.macroScale : 0;
                tOp = slot.macroVisible ? 1 : 0;
              }
            }
          }
        }

        posX[i] += (tx - posX[i]) * matRate;
        posY[i] += (ty - posY[i]) * matRate;
        posZ[i] += (tz - posZ[i]) * matRate;
        rotY[i] += (trY - rotY[i]) * matRate;
        rotZ[i] += (trZ - rotZ[i]) * matRate;
        scaleArr[i] += (tScale - scaleArr[i]) * matRate;
        opLerp[i] += (tOp - opLerp[i]) * matRate;
        const hTarget = i === hoveredGlobalIdx && !curFocused ? 1 : 0;
        hoverLerp[i] += (hTarget - hoverLerp[i]) * (prefersReduced ? 1 : 1 - Math.exp(-12 * dt));
      }

      // Report center item changes cleanly for Exhibition & Timeline descriptors.
      let desiredCenter: OverviewGalleryItem | null = null;
      if (!curFocused) {
        if (curMode === 'exhibition' && visItems.length > 0) {
          desiredCenter = visItems[clamp(Math.round(cam.exhibitionIdx), 0, visItems.length - 1)] ?? null;
        } else if (curMode === 'timeline') {
          desiredCenter = timelineBestItem;
        }
      }
      const nextCenterId = desiredCenter?.id ?? null;
      if (nextCenterId !== lastCenterReportedId) {
        lastCenterReportedId = nextCenterId;
        callbacksRef.current.onCenterItemChange(desiredCenter);
      }

      // Push instance matrices & shader attributes per bucket.
      const focusedGlobalIdx = curFocused ? (itemIdToGlobal.get(curFocused.id) ?? -1) : -1;
      for (const bucket of buckets) {
        const mat = bucket.mesh.material;
        mat.uniforms.uCurvature.value = curCurvature;
        mat.uniforms.uVelocity.value.set(
          clamp(cam.velX * 0.08, -2.5, 2.5),
          clamp(cam.velY * 0.08, -2.5, 2.5),
        );
        mat.uniforms.uMouse.value.copy(mouseSmooth);
        mat.uniforms.uDim.value = dimLerp;
        mat.uniforms.uCamZ.value = cam.z;
        mat.uniforms.uTime.value = elapsed;

        for (let localIdx = 0; localIdx < bucket.itemIndices.length; localIdx++) {
          const g = bucket.itemIndices[localIdx];
          const hidden = opLerp[g] < 0.015 || scaleArr[g] < 0.015;
          dummy.position.set(posX[g], posY[g], posZ[g]);
          dummy.rotation.set(0, rotY[g], rotZ[g]);
          dummy.scale.setScalar(hidden ? 0 : scaleArr[g]);
          dummy.updateMatrix();
          bucket.mesh.setMatrixAt(localIdx, dummy.matrix);

          bucket.opacities[localIdx] = hidden ? 0 : opLerp[g];
          bucket.hovers[localIdx] = hoverLerp[g];
          bucket.selecteds[localIdx] = g === focusedGlobalIdx ? 1 : 0;
        }
        bucket.mesh.instanceMatrix.needsUpdate = true;
        bucket.opacityAttr.needsUpdate = true;
        bucket.hoverAttr.needsUpdate = true;
        bucket.selectedAttr.needsUpdate = true;
      }

      // Raycast hover picking; keep hover alive on stationary clicks until pointer drag exceeds threshold.
      if (!curFocused && !dragging && pointerNdc.x >= -1 && pointerNdc.x <= 1) {
        hoveredGlobalIdx = pickAtPointer();
      } else if (curFocused || (dragging && movedDist >= 7)) {
        hoveredGlobalIdx = -1;
      }

      hoveredClusterName =
        curMode === 'constellations' && !curExpanded && hoveredGlobalIdx >= 0
          ? (sourceItems[hoveredGlobalIdx]?.constellation || sourceItems[hoveredGlobalIdx]?.collection || null)
          : null;

      if (hoveredClusterName !== lastClusterReported) {
        lastClusterReported = hoveredClusterName;
        callbacksRef.current.onHoverClusterChange?.(
          hoveredClusterName ? (constellationCache.clusterByName.get(hoveredClusterName) ?? null) : null,
        );
      }

      if (hoveredGlobalIdx !== lastHoveredReported) {
        lastHoveredReported = hoveredGlobalIdx;
        const hoveredItem = hoveredGlobalIdx >= 0 ? sourceItems[hoveredGlobalIdx] : null;
        canvas.style.cursor = hoveredItem ? 'pointer' : dragging ? 'grabbing' : 'grab';
        if (hoveredItem) {
          targetAccent.set(hoveredItem.palette[0] || '#d4a843');
        } else if (!curFocused) {
          targetAccent.set('#d4a843');
        }
        callbacksRef.current.onHoverItem(hoveredItem);
      }

      // Update focused Stage overlay plane.
      stageState.opacity += ((curFocused ? 1 : 0) - stageState.opacity) * (prefersReduced ? 1 : 1 - Math.exp(-9 * dt));
      if (stageState.mix < 1) {
        stageState.mix = Math.min(1, stageState.mix + (prefersReduced ? 1 : dt * 3.1));
        stageUniforms.uMix.value = stageState.mix;
      }
      if (stageState.opacity > 0.01 && curFocused) {
        stageMesh.visible = true;
        targetAccent.set(curFocused.palette[0] || '#d4a843');
        stageUniforms.uAccent.value.copy(smoothAccent);
        stageUniforms.uMouse.value.copy(mouseSmooth);
        stageUniforms.uOpacity.value = stageState.opacity;
        stageUniforms.uTilt.value.set((mouseSmooth.x - 0.5) * 0.45, (mouseSmooth.y - 0.5) * 0.35);

        const viewW = host.clientWidth || window.innerWidth;
        const isNarrow = viewW < 960;
        const dist = 3.9;
        const vHeight = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5)) * dist;
        const vWidth = vHeight * camera.aspect;
        const targetPlaneW = isNarrow ? vWidth * 0.86 : Math.min(vWidth * 0.54, vHeight * 0.62 * (16 / 9));
        const scale = targetPlaneW / PLATE_W;
        const xOff = isNarrow ? 0 : -vWidth * 0.165;
        const yOff = isNarrow ? vHeight * 0.15 : 0.09;
        stageMesh.position.set(cam.x + xOff, cam.y + yOff, cam.z - dist);
        stageMesh.scale.setScalar(scale * (0.94 + 0.06 * stageState.opacity));
      } else {
        stageMesh.visible = false;
      }

      // Project constellation pills every frame (zero React churn, crisp alignment during zoom/expand).
      if (curMode === 'constellations' && !curFocused && labelLayerRef.current) {
        const w = host.clientWidth || window.innerWidth;
        const h = host.clientHeight || window.innerHeight;
        for (const cluster of constellationCache.clusters) {
          const el = labelElsRef.current.get(cluster.name);
          if (!el) continue;
          let px = cluster.cx;
          let py = cluster.stackBottomY;
          let pz = 0.28;
          if (expandedCluster) {
            if (cluster.name === expandedCluster.name) {
              py = cluster.cy + cluster.expandedHeight * 0.5 + 0.9;
              pz = 0.22;
            } else {
              const rec = computeRecessedOffset(cluster, expandedCluster);
              px = rec.x;
              py = rec.y + cluster.stackBottomY - cluster.cy;
              pz = rec.z;
            }
          }
          projVec.set(px, py, pz).project(camera);
          const isExp = expandedCluster?.name === cluster.name;
          const visible = !isExp && projVec.z > -1 && projVec.z < 1 && Math.abs(projVec.x) < 1.15 && Math.abs(projVec.y) < 1.15;
          if (!visible) {
            el.style.opacity = '0';
            el.style.pointerEvents = 'none';
          } else {
            const sx = (projVec.x * 0.5 + 0.5) * w;
            const sy = (-projVec.y * 0.5 + 0.5) * h;
            const isRec = Boolean(expandedCluster && !isExp);
            el.style.transform = `translate3d(${sx}px, ${sy}px, 0) translate(-50%, 0)`;
            el.style.opacity = isRec ? '0.32' : '0.96';
            el.style.pointerEvents = 'auto';
          }
        }
      }

      // Sync horizontal timeline ruler ticks & live center readout every frame.
      if (curMode === 'timeline' && !curFocused && rulerRef.current) {
        const w = rulerRef.current.clientWidth || host.clientWidth || window.innerWidth;
        for (const tick of timelineCache.ticks) {
          const el = tickElsRef.current.get(`${tick.u}:${tick.label}`);
          if (!el) continue;
          const worldX = (tick.u - 0.5) * spanW;
          projVec.set(worldX, 0, 0).project(camera);
          const sx = (projVec.x * 0.5 + 0.5) * w;
          if (projVec.z < -1 || projVec.z > 1 || sx < -80 || sx > w + 80) {
            el.style.opacity = '0';
          } else {
            el.style.opacity = tick.major ? '1' : '0.78';
            el.style.transform = `translate3d(${sx}px, 0, 0) translateX(-50%)`;
          }
        }
        for (const band of timelineCache.bands) {
          const el = bandElsRef.current.get(band.id);
          if (!el) continue;
          const x1 = ((band.uStart - 0.5) * spanW);
          const x2 = ((band.uEnd - 0.5) * spanW);
          projVec.set(x1, 0, 0).project(camera);
          const s1 = (projVec.x * 0.5 + 0.5) * w;
          projVec.set(x2, 0, 0).project(camera);
          const s2 = (projVec.x * 0.5 + 0.5) * w;
          const bw = s2 - s1;
          if (s2 < -40 || s1 > w + 40 || bw < 16) {
            el.style.opacity = '0';
          } else {
            el.style.opacity = '1';
            el.style.transform = `translate3d(${s1}px, 0, 0)`;
            el.style.width = `${Math.max(16, bw)}px`;
          }
        }
        if (needleLabelRef.current) {
          const info = interpolateYearAtU(cam.timelineU, timelineCache.bands);
          needleLabelRef.current.textContent = `${info.label} · ${info.eraLabel}`;
        }
        if (zoomPillRef.current) {
          zoomPillRef.current.textContent =
            spreadMix < 0.32 ? 'Macro · Piled' : spreadMix > 0.72 ? 'Micro · Spaced' : 'Zooming…';
        }
      }

      renderer.autoClear = true;
      renderer.render(backdropScene, backdropCamera);
      renderer.autoClear = false;
      renderer.clearDepth();
      renderer.render(scene, camera);

      rafId = requestAnimationFrame(animate);
    };

    rafId = requestAnimationFrame(animate);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObs.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown);
      canvas.removeEventListener('webglcontextlost', onContextLost);

      buckets.forEach(b => {
        b.mesh.geometry.dispose();
        b.mesh.material.dispose();
      });
      stageGeo.dispose();
      stageMat.dispose();
      if (stageState.fallbackTex) stageState.fallbackTex.dispose();
      if (stageState.heroTex) stageState.heroTex.dispose();
      if (stageState.stripTex) stageState.stripTex.dispose();
      plateGeo.dispose();
      backdropGeo.dispose();
      backdropMat.dispose();
      disposableTextures.forEach(t => t.dispose());
      renderer.dispose();
      if (canvas.parentNode === host) host.removeChild(canvas);
    };
  }, [allItems, manifest]);

  const onRulerPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    rulerDraggingRef.current = true;
    rulerLastXRef.current = e.clientX;
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onRulerPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!rulerDraggingRef.current) return;
    const dx = e.clientX - rulerLastXRef.current;
    rulerLastXRef.current = e.clientX;
    const cam = cameraStateRef.current;
    const spanW = Math.max(8, timelineSpanRef.current);
    cam.timelineTargetU = clamp(cam.timelineTargetU - (dx * cam.z * 0.00175) / spanW, 0, 1);
  };

  const onRulerPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!rulerDraggingRef.current) return;
    rulerDraggingRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  return (
    <div className="overview-canvas-host" ref={hostRef}>
      {mode === 'constellations' && !focusedItem && (
        <div className="overview-constellation-layer" ref={labelLayerRef} aria-label="Tradition constellations">
          {clusters.map(cluster => {
            const isExpanded = expandedConstellation === cluster.name;
            const isRecessed = Boolean(expandedConstellation && !isExpanded);
            return (
              <button
                key={cluster.name}
                type="button"
                className={`overview-constellation-pill ${isExpanded ? 'is-expanded' : ''} ${isRecessed ? 'is-recessed' : ''}`}
                aria-pressed={isExpanded}
                ref={el => {
                  if (el) labelElsRef.current.set(cluster.name, el);
                  else labelElsRef.current.delete(cluster.name);
                }}
                onClick={() => {
                  if (isExpanded) {
                    onExpandConstellation(null);
                  } else {
                    onExpandConstellation(cluster.name);
                  }
                }}
              >
                <span className="overview-constellation-dot" style={{ background: cluster.accent }} aria-hidden="true" />
                <span className="overview-constellation-name">{cluster.name}</span>
                <small>{cluster.count}</small>
              </button>
            );
          })}
        </div>
      )}

      {mode === 'timeline' && !focusedItem && (
        <div
          className="overview-timeline-axis"
          ref={rulerRef}
          role="region"
          aria-label="Chronological timeline scale — drag horizontally to scrub dates"
          onPointerDown={onRulerPointerDown}
          onPointerMove={onRulerPointerMove}
          onPointerUp={onRulerPointerUp}
        >
          <div className="overview-timeline-bands" aria-hidden="true">
            {timelineMeta.bands.map(band => (
              <div
                key={band.id}
                className="overview-timeline-band"
                ref={el => {
                  if (el) bandElsRef.current.set(band.id, el);
                  else bandElsRef.current.delete(band.id);
                }}
              >
                <span>{band.shortLabel}</span>
              </div>
            ))}
          </div>

          <div className="overview-timeline-rail-line" aria-hidden="true" />

          <div className="overview-timeline-ticks" aria-hidden="true">
            {timelineMeta.ticks.map(tick => {
              const key = `${tick.u}:${tick.label}`;
              return (
                <div
                  key={key}
                  className={`overview-timeline-tick ${tick.major ? 'is-major' : ''}`}
                  ref={el => {
                    if (el) tickElsRef.current.set(key, el);
                    else tickElsRef.current.delete(key);
                  }}
                >
                  <i />
                  <span>{tick.label}</span>
                </div>
              );
            })}
          </div>

          <div className="overview-timeline-needle" aria-hidden="true">
            <span className="overview-timeline-needle-label" ref={needleLabelRef}>
              —
            </span>
          </div>

          <span className="overview-timeline-zoom-pill" ref={zoomPillRef} aria-hidden="true">
            Macro · Piled
          </span>
        </div>
      )}
    </div>
  );
}
