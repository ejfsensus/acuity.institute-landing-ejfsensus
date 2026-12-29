import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

const STRIP_COLS = 3;
const STRIP_ROWS = 2;
const CELL_W = 640;
const CELL_H = 360;

export type LiveSampleProgress = {
  loaded: number;
  total: number;
  canvas: HTMLCanvasElement;
};

/**
 * Progressively render up to 6 representative slides from a live PDF into an offscreen
 * 3x2 (1920x720) canvas so uncaptured decks still support multi-slide WebGL chapter scrubbing.
 */
export function startLiveSlideSampler(
  pdfUrl: string,
  samplePages: number[],
  onProgress: (progress: LiveSampleProgress) => void,
  onError?: (reason: string) => void,
): () => void {
  let cancelled = false;
  let pdfDoc: PDFDocumentProxy | undefined;
  const task = getDocument({
    url: pdfUrl,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
    cMapUrl: '/pdfjs/cmaps/',
    cMapPacked: true,
    wasmUrl: '/pdfjs/wasm/',
  });

  const canvas = document.createElement('canvas');
  canvas.width = STRIP_COLS * CELL_W;
  canvas.height = STRIP_ROWS * CELL_H;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#09090f';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  const pages = samplePages.slice(0, STRIP_COLS * STRIP_ROWS);

  void (async () => {
    try {
      pdfDoc = await task.promise;
      if (cancelled || !ctx) return;
      let loaded = 0;
      for (let i = 0; i < pages.length; i++) {
        if (cancelled) return;
        const pageNum = Math.max(1, Math.min(pdfDoc.numPages, pages[i]));
        const page = await pdfDoc.getPage(pageNum);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(CELL_W / Math.max(1, base.width), CELL_H / Math.max(1, base.height));
        const viewport = page.getViewport({ scale });
        const cellCanvas = document.createElement('canvas');
        cellCanvas.width = Math.ceil(viewport.width);
        cellCanvas.height = Math.ceil(viewport.height);
        await page.render({ canvas: cellCanvas, viewport }).promise;
        if (cancelled) return;
        const col = i % STRIP_COLS;
        const row = Math.floor(i / STRIP_COLS);
        const dx = col * CELL_W + (CELL_W - viewport.width) * 0.5;
        const dy = row * CELL_H + (CELL_H - viewport.height) * 0.5;
        ctx.drawImage(cellCanvas, dx, dy, viewport.width, viewport.height);
        loaded++;
        onProgress({ loaded, total: pages.length, canvas });
        page.cleanup();
      }
    } catch {
      if (!cancelled) onError?.('Live slide preview unavailable for this PDF.');
    }
  })();

  return () => {
    cancelled = true;
    void task.destroy();
  };
}
