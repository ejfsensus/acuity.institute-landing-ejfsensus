import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import type { GalleryManifest, GalleryMode, OverviewGalleryItem } from '../../data/libraryOverviewsGallery';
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

export type OverviewWorldCanvasProps = {
  items: OverviewGalleryItem[];
  allItems: OverviewGalleryItem[];
  manifest: GalleryManifest;
  mode: GalleryMode;
  focusedItem: OverviewGalleryItem | null;
  slideIndex: number;
  liveStripCanvas: HTMLCanvasElement | null;
  liveStripVersion: number;
  resetSignal: number;
  zoomSignal: { delta: number; seq: number };
  onSelectItem: (item: OverviewGalleryItem) => void;
  onHoverItem: (item: OverviewGalleryItem | null) => void;
  onConstellationJump?: (collection: string) => void;
  onWebglUnavailable: () => void;
};

type ClusterInfo = {
  collection: string;
  count: number;
  cx: number;
  cy: number;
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
      // Gently weight horizontal spread to match widescreen 16:9 viewports.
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

function buildConstellationLayout(activeItems: OverviewGalleryItem[]): {
  positions: Map<string, { x: number; y: number; z: number }>;
  clusters: ClusterInfo[];
} {
  const groups = new Map<string, OverviewGalleryItem[]>();
  for (const item of activeItems) {
    const list = groups.get(item.collection) ?? [];
    list.push(item);
    groups.set(item.collection, list);
  }
  const sortedGroups = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const positions = new Map<string, { x: number; y: number; z: number }>();
  const clusters: ClusterInfo[] = [];

  const goldenAngle = 2.399963229728653;
  let placed = 0;
  for (const [collection, list] of sortedGroups) {
    const cols = Math.max(2, Math.min(5, Math.ceil(Math.sqrt(list.length * 1.15))));
    const rows = Math.ceil(list.length / cols);
    const radius = placed === 0 ? 0 : 12.2 * Math.sqrt(placed * 0.92 + 0.5);
    const angle = placed * goldenAngle;
    const cx = Math.cos(angle) * radius * 1.18;
    const cy = Math.sin(angle) * radius * 0.78;
    clusters.push({ collection, count: list.length, cx, cy });
    list.forEach((item, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const x = cx + (col - (cols - 1) * 0.5) * 2.95;
      const y = cy - (row - (rows - 1) * 0.5) * 1.85;
      positions.set(item.id, { x, y, z: -0.25 });
    });
    placed++;
  }
  return { positions, clusters };
}

function uvRectForStripCell(cellIndex: number, isStrip: boolean): [number, number, number, number] {
  if (!isStrip) return [0, 0, 1, 1];
  const idx = Math.max(0, Math.min(STRIP_COLS * STRIP_ROWS - 1, cellIndex));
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

export default function OverviewWorldCanvas({
  items,
  allItems,
  manifest,
  mode,
  focusedItem,
  slideIndex,
  liveStripCanvas,
  liveStripVersion,
  resetSignal,
  zoomSignal,
  onSelectItem,
  onHoverItem,
  onConstellationJump,
  onWebglUnavailable,
}: OverviewWorldCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const labelLayerRef = useRef<HTMLDivElement>(null);
  const labelElsRef = useRef<Map<string, HTMLButtonElement>>(new Map());

  const callbacksRef = useRef({ onSelectItem, onHoverItem, onWebglUnavailable });
  callbacksRef.current = { onSelectItem, onHoverItem, onWebglUnavailable };

  const propsRef = useRef({ items, allItems, mode, focusedItem, slideIndex, liveStripCanvas, liveStripVersion });
  propsRef.current = { items, allItems, mode, focusedItem, slideIndex, liveStripCanvas, liveStripVersion };

  const clusters = useMemo(() => {
    if (mode !== 'constellations') return [] as ClusterInfo[];
    return buildConstellationLayout(items).clusters;
  }, [mode, items]);

  const jumpRef = useRef<(cx: number, cy: number) => void>(() => {});
  const lastZoomSeqRef = useRef(0);
  const lastResetRef = useRef(0);
  const cameraStateRef = useRef({
    targetX: 0,
    targetY: 0,
    targetZ: 8.6,
    x: 0,
    y: 0,
    z: 8.6,
    velX: 0,
    velY: 0,
    exhibitionIdx: 0,
    exhibitionTarget: 0,
  });

  // Trigger camera reset when requested.
  useEffect(() => {
    if (resetSignal === lastResetRef.current) return;
    lastResetRef.current = resetSignal;
    const cam = cameraStateRef.current;
    cam.targetX = 0;
    cam.targetY = 0;
    cam.targetZ = mode === 'constellations' ? 16 : mode === 'exhibition' ? 5.6 : 8.6;
    cam.exhibitionTarget = 0;
  }, [resetSignal, mode]);

  // Trigger incremental zoom buttons.
  useEffect(() => {
    if (zoomSignal.seq === lastZoomSeqRef.current) return;
    lastZoomSeqRef.current = zoomSignal.seq;
    const cam = cameraStateRef.current;
    cam.targetZ = Math.max(4.4, Math.min(24, cam.targetZ + zoomSignal.delta));
  }, [zoomSignal]);

  const prevModeRef = useRef<GalleryMode | null>(null);
  // Adjust default camera distance when switching spatial modes.
  useEffect(() => {
    if (prevModeRef.current === mode) return;
    prevModeRef.current = mode;
    const cam = cameraStateRef.current;
    if (mode === 'world') {
      cam.targetX = 0;
      cam.targetY = 0;
      cam.targetZ = 8.4;
    } else if (mode === 'exhibition') {
      cam.targetX = 0;
      cam.targetY = 0;
      cam.targetZ = 5.4;
      const idx = focusedItem ? Math.max(0, items.findIndex(it => it.id === focusedItem.id)) : Math.round(cam.exhibitionTarget);
      cam.exhibitionTarget = Math.max(0, Math.min(Math.max(0, items.length - 1), idx));
    } else {
      cam.targetX = 0;
      cam.targetY = 0;
      cam.targetZ = 18.5;
    }
  }, [mode, focusedItem, items]);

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
    const camera = new THREE.PerspectiveCamera(42, (host.clientWidth || window.innerWidth) / Math.max(1, host.clientHeight || window.innerHeight), 0.1, 100);
    camera.position.set(0, 0, cameraStateRef.current.z);

    // 1. Ambient Backdrop Quad
    const backdropScene = new THREE.Scene();
    const backdropCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const backdropUniforms = {
      uResolution: { value: new THREE.Vector2(host.clientWidth || window.innerWidth, host.clientHeight || window.innerHeight) },
      uMouse: { value: new THREE.Vector2(0.5, 0.5) },
      uAccent: { value: new THREE.Color('#d4a843') },
      uTime: { value: 0 },
      uStageFocus: { value: 0 },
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

    // Empty 1x1 fallback texture to prevent WebGL warnings while sheets stream in.
    const blankData = new Uint8Array([14, 13, 21, 255]);
    const blankTex = new THREE.DataTexture(blankData, 1, 1, THREE.RGBAFormat);
    blankTex.flipY = false;
    blankTex.colorSpace = THREE.SRGBColorSpace;
    blankTex.needsUpdate = true;

    // 2. Partition allItems into InstancedMesh buckets: real atlas sheets + procedural atlas sheets.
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

    // Real WebP Atlas Buckets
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

    // Procedural Archival Atlas Buckets (drawn incrementally so startup paints at 60fps!)
    const procQueue: Array<{
      ctx: CanvasRenderingContext2D;
      tex: THREE.CanvasTexture;
      item: OverviewGalleryItem;
      localIdx: number;
    }> = [];

    for (let start = 0; start < uncapturedIndices.length; start += PROC_TILES_PER_SHEET) {
      const slice = uncapturedIndices.slice(start, start + PROC_TILES_PER_SHEET);
      const canvas = document.createElement('canvas');
      canvas.width = PROC_ATLAS_COLS * PROC_TILE_W;
      canvas.height = PROC_ATLAS_ROWS * PROC_TILE_H;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#09090f';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      const tex = new THREE.CanvasTexture(canvas);
      tex.flipY = false;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      disposableTextures.push(tex);

      const sheetIdx = Math.floor(start / PROC_TILES_PER_SHEET);
      buckets.push(
        createBucket(`proc-${sheetIdx}`, false, sheetIdx, PROC_ATLAS_COLS, PROC_ATLAS_ROWS, slice, tex),
      );
      if (ctx) {
        slice.forEach((globalIdx, localIdx) => {
          procQueue.push({ ctx, tex, item: sourceItems[globalIdx], localIdx });
        });
      }
    }

    // Map global index -> live spring state (one per source item)
    const count = sourceItems.length;
    const posX = new Float32Array(count);
    const posY = new Float32Array(count);
    const posZ = new Float32Array(count);
    const rotY = new Float32Array(count);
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

    // 3. Elevated Focal Stage Plate (high-res Hero + 6-slide Chapter Strip cross-dissolve)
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

      // Immediate crisp preview: reuse the already-loaded real atlas tile sub-rect when available
      // so Stage opens instantaneously with zero procedural flash while stripUrl decodes.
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

      // Load pre-captured high-res Hero + 6-slide Chapter Strip if available.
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
          // Keep hero crisp on slide 0 if loaded; use strip for chapters 1..5 or immediately when requested.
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

    stageRef.current.applyLiveCanvas = canvas => {
      if (!canvas || !stageState.item) return;
      if (!stageState.stripTex || !(stageState.stripTex instanceof THREE.CanvasTexture)) {
        const tex = new THREE.CanvasTexture(canvas);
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

    // Jump helper for constellation pills.
    jumpRef.current = (cx, cy) => {
      const cam = cameraStateRef.current;
      cam.targetX = cx;
      cam.targetY = cy;
      cam.targetZ = 10.5;
    };

    // 4. Interaction State (drag pan, wheel pan/zoom, raycast pick)
    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2(-2, -2);
    const mouseTarget = new THREE.Vector2(0.5, 0.5);
    const mouseSmooth = new THREE.Vector2(0.5, 0.5);
    const targetAccent = new THREE.Color('#d4a843');
    const smoothAccent = new THREE.Color('#d4a843');
    let hoveredGlobalIdx = -1;
    let dragging = false;
    let movedDist = 0;
    let lastX = 0;
    let lastY = 0;

    const canvas = renderer.domElement;
    const onPointerDown = (e: PointerEvent) => {
      if (propsRef.current.focusedItem) return;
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
      if (propsRef.current.mode === 'exhibition') {
        const countVis = Math.max(1, propsRef.current.items.length);
        cam.exhibitionTarget = Math.max(0, Math.min(countVis - 1, cam.exhibitionTarget - dx * 0.0085));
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
      if (movedDist < 7 && !propsRef.current.focusedItem && hoveredGlobalIdx >= 0) {
        const chosen = sourceItems[hoveredGlobalIdx];
        if (chosen) callbacksRef.current.onSelectItem(chosen);
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (propsRef.current.focusedItem) return;
      e.preventDefault();
      const cam = cameraStateRef.current;
      if (e.ctrlKey || e.metaKey) {
        cam.targetZ = Math.max(4.4, Math.min(24, cam.targetZ + e.deltaY * 0.015));
        return;
      }
      if (propsRef.current.mode === 'exhibition') {
        const countVis = Math.max(1, propsRef.current.items.length);
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        cam.exhibitionTarget = Math.max(0, Math.min(countVis - 1, cam.exhibitionTarget + delta * 0.0032));
        return;
      }
      const factor = cam.z * 0.0016;
      cam.targetX += e.deltaX * factor;
      cam.targetY -= e.deltaY * factor;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (propsRef.current.focusedItem) return;
      if (e.target instanceof HTMLElement && e.target.closest('input,select,textarea,button,a')) return;
      const cam = cameraStateRef.current;
      const step = propsRef.current.mode === 'constellations' ? 3.5 : 2.1;
      if (propsRef.current.mode === 'exhibition') {
        const countVis = Math.max(1, propsRef.current.items.length);
        if (e.key === 'ArrowRight') cam.exhibitionTarget = Math.min(countVis - 1, Math.round(cam.exhibitionTarget) + 1);
        else if (e.key === 'ArrowLeft') cam.exhibitionTarget = Math.max(0, Math.round(cam.exhibitionTarget) - 1);
        else if (e.key === 'Enter' && propsRef.current.items[Math.round(cam.exhibitionTarget)]) {
          callbacksRef.current.onSelectItem(propsRef.current.items[Math.round(cam.exhibitionTarget)]);
        }
        return;
      }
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
    let frameCount = 0;
    let stageFocusLerp = 0;
    let dimLerp = 1;
    let lastHoveredReported = -1;

    // Cache layout snapshots when items/mode change so frame loop does zero allocations.
    let cachedKey = '';
    let activeOrderMap = new Map<string, number>();
    let spiralCache = buildSpiralSlots(0);
    let constellationCache = buildConstellationLayout([]);

    const animate = () => {
      const now = performance.now();
      const dt = Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
      lastNow = now;
      elapsed += dt;
      frameCount++;

      // Incrementally draw up to 6 procedural archival plates per frame so first paint is instant.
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

      const { items: visItems, mode: curMode, focusedItem: curFocused } = propsRef.current;
      const layoutKey = `${curMode}|${visItems.length}|${visItems[0]?.id ?? ''}|${visItems[visItems.length - 1]?.id ?? ''}`;
      if (layoutKey !== cachedKey) {
        cachedKey = layoutKey;
        activeOrderMap = new Map(visItems.map((it, idx) => [it.id, idx]));
        spiralCache = buildSpiralSlots(visItems.length);
        constellationCache = curMode === 'constellations' ? buildConstellationLayout(visItems) : { positions: new Map(), clusters: [] };
      }

      const cam = cameraStateRef.current;
      const lerpRate = prefersReduced ? 1 : 1 - Math.exp(-8.5 * dt);
      const prevX = cam.x;
      const prevY = cam.y;
      cam.x += (cam.targetX - cam.x) * lerpRate;
      cam.y += (cam.targetY - cam.y) * lerpRate;
      cam.z += (cam.targetZ - cam.z) * lerpRate;
      cam.exhibitionIdx += (cam.exhibitionTarget - cam.exhibitionIdx) * lerpRate;

      cam.velX = (cam.x - prevX) / dt;
      cam.velY = (cam.y - prevY) / dt;

      camera.position.set(cam.x, cam.y, cam.z);
      mouseSmooth.lerp(mouseTarget, lerpRate);
      smoothAccent.lerp(targetAccent, 1 - Math.exp(-4.5 * dt));

      const focusTarget = curFocused ? 1 : 0;
      stageFocusLerp += (focusTarget - stageFocusLerp) * (prefersReduced ? 1 : 1 - Math.exp(-7 * dt));
      dimLerp += ((curFocused ? 0.14 : 1) - dimLerp) * (prefersReduced ? 1 : 1 - Math.exp(-7 * dt));

      backdropUniforms.uTime.value = elapsed;
      backdropUniforms.uMouse.value.copy(mouseSmooth);
      backdropUniforms.uAccent.value.copy(smoothAccent);
      backdropUniforms.uStageFocus.value = stageFocusLerp;

      const worldW = spiralCache.cols * WORLD_SPACING_X;
      const worldH = spiralCache.rows * WORLD_SPACING_Y;
      const curCurvature = curMode === 'world' ? 0.24 : curMode === 'constellations' ? 0.06 : 0.0;

      // Update spring transforms for all source items.
      const matRate = prefersReduced ? 1 : 1 - Math.exp(-9 * dt);
      for (let i = 0; i < count; i++) {
        const item = sourceItems[i];
        const visIdx = activeOrderMap.get(item.id);
        let tx = posX[i];
        let ty = posY[i];
        let tz = -4.5;
        let trY = 0;
        let tScale = 0.72;
        let tOp = 0;

        if (visIdx !== undefined) {
          tOp = 1;
          tScale = 1;
          if (curMode === 'world') {
            const slot = spiralCache.coords[visIdx] ?? { col: 0, row: 0 };
            const stagger = Math.abs(slot.row) % 2 === 1 ? WORLD_SPACING_X * 0.45 : 0;
            let rawX = slot.col * WORLD_SPACING_X + stagger;
            let rawY = -slot.row * WORLD_SPACING_Y;
            // Toroidal wrap around the camera so world grid is truly infinite!
            if (worldW > WORLD_SPACING_X * 4) {
              rawX = cam.x + ((((rawX - cam.x + worldW * 0.5) % worldW) + worldW) % worldW) - worldW * 0.5;
            }
            if (worldH > WORLD_SPACING_Y * 4) {
              rawY = cam.y + ((((rawY - cam.y + worldH * 0.5) % worldH) + worldH) % worldH) - worldH * 0.5;
            }
            // Snap wrapped jumps instantaneously instead of streaking across screen!
            if (Math.abs(rawX - posX[i]) > worldW * 0.45) posX[i] = rawX;
            if (Math.abs(rawY - posY[i]) > worldH * 0.45) posY[i] = rawY;
            tx = rawX;
            ty = rawY;
            tz = 0;
          } else if (curMode === 'exhibition') {
            const rel = visIdx - cam.exhibitionIdx;
            tx = cam.x + rel * EXHIBITION_SPACING;
            ty = cam.y;
            tz = -Math.min(4.8, Math.abs(rel) * 0.62);
            trY = Math.max(-0.46, Math.min(0.46, -rel * 0.16));
            tScale = Math.abs(rel) < 0.5 ? 1.12 : Math.max(0.76, 1 - Math.abs(rel) * 0.08);
            tOp = Math.max(0, 1 - Math.max(0, Math.abs(rel) - 3.6) * 0.55);
          } else {
            const pt = constellationCache.positions.get(item.id);
            if (pt) {
              tx = pt.x;
              ty = pt.y;
              tz = pt.z;
            }
          }
        }

        posX[i] += (tx - posX[i]) * matRate;
        posY[i] += (ty - posY[i]) * matRate;
        posZ[i] += (tz - posZ[i]) * matRate;
        rotY[i] += (trY - rotY[i]) * matRate;
        scaleArr[i] += (tScale - scaleArr[i]) * matRate;
        opLerp[i] += (tOp - opLerp[i]) * matRate;
        const hTarget = i === hoveredGlobalIdx && !curFocused ? 1 : 0;
        hoverLerp[i] += (hTarget - hoverLerp[i]) * (prefersReduced ? 1 : 1 - Math.exp(-12 * dt));
      }

      // Push instance matrices & shader attributes per bucket.
      const focusedGlobalIdx = curFocused ? (itemIdToGlobal.get(curFocused.id) ?? -1) : -1;
      for (const bucket of buckets) {
        const mat = bucket.mesh.material;
        mat.uniforms.uCurvature.value = curCurvature;
        mat.uniforms.uVelocity.value.set(
          Math.max(-2.5, Math.min(2.5, cam.velX * 0.08)),
          Math.max(-2.5, Math.min(2.5, cam.velY * 0.08)),
        );
        mat.uniforms.uMouse.value.copy(mouseSmooth);
        mat.uniforms.uDim.value = dimLerp;
        mat.uniforms.uTime.value = elapsed;

        for (let localIdx = 0; localIdx < bucket.itemIndices.length; localIdx++) {
          const g = bucket.itemIndices[localIdx];
          dummy.position.set(posX[g], posY[g], posZ[g]);
          dummy.rotation.set(0, rotY[g], 0);
          dummy.scale.setScalar(scaleArr[g]);
          dummy.updateMatrix();
          bucket.mesh.setMatrixAt(localIdx, dummy.matrix);

          bucket.opacities[localIdx] = opLerp[g];
          bucket.hovers[localIdx] = hoverLerp[g];
          bucket.selecteds[localIdx] = g === focusedGlobalIdx ? 1 : 0;
        }
        bucket.mesh.instanceMatrix.needsUpdate = true;
        bucket.opacityAttr.needsUpdate = true;
        bucket.hoverAttr.needsUpdate = true;
        bucket.selectedAttr.needsUpdate = true;
      }

      // Raycast hover picking when not dragging and not on Stage.
      if (!curFocused && !dragging && pointerNdc.x >= -1 && pointerNdc.x <= 1) {
        raycaster.setFromCamera(pointerNdc, camera);
        let bestDist = Infinity;
        let bestIdx = -1;
        for (const bucket of buckets) {
          const hits = raycaster.intersectObject(bucket.mesh, false);
          for (const hit of hits) {
            if (hit.instanceId === undefined) continue;
            const g = bucket.itemIndices[hit.instanceId];
            if (opLerp[g] < 0.25) continue;
            if (hit.distance < bestDist) {
              bestDist = hit.distance;
              bestIdx = g;
            }
          }
        }
        hoveredGlobalIdx = bestIdx;
      } else if (curFocused || dragging) {
        hoveredGlobalIdx = -1;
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

      // Project constellation island pills directly onto DOM refs (no React re-render per frame).
      if (curMode === 'constellations' && !curFocused && frameCount % 2 === 0 && labelLayerRef.current) {
        const w = host.clientWidth || window.innerWidth;
        const h = host.clientHeight || window.innerHeight;
        for (const cluster of constellationCache.clusters) {
          const el = labelElsRef.current.get(cluster.collection);
          if (!el) continue;
          projVec.set(cluster.cx, cluster.cy + 3.2, 0).project(camera);
          const visible = projVec.z > -1 && projVec.z < 1 && Math.abs(projVec.x) < 1.15 && Math.abs(projVec.y) < 1.15;
          if (!visible) {
            el.style.opacity = '0';
            el.style.pointerEvents = 'none';
          } else {
            const sx = (projVec.x * 0.5 + 0.5) * w;
            const sy = (-projVec.y * 0.5 + 0.5) * h;
            el.style.transform = `translate3d(${sx}px, ${sy}px, 0) translate(-50%, -100%)`;
            el.style.opacity = '0.92';
            el.style.pointerEvents = 'auto';
          }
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

  return (
    <div className="overview-canvas-host" ref={hostRef}>
      {mode === 'constellations' && !focusedItem && (
        <div className="overview-constellation-layer" ref={labelLayerRef} aria-label="Tradition clusters">
          {clusters.map(cluster => (
            <button
              key={cluster.collection}
              type="button"
              className="overview-constellation-pill"
              ref={el => {
                if (el) labelElsRef.current.set(cluster.collection, el);
                else labelElsRef.current.delete(cluster.collection);
              }}
              onClick={() => {
                jumpRef.current(cluster.cx, cluster.cy);
                onConstellationJump?.(cluster.collection);
              }}
            >
              <span>{cluster.collection}</span>
              <small>{cluster.count}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
