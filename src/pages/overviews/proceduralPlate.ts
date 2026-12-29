import type { OverviewGalleryItem } from '../../data/libraryOverviewsGallery';

export const PROC_ATLAS_COLS = 6;
export const PROC_ATLAS_ROWS = 6;
export const PROC_TILE_W = 320;
export const PROC_TILE_H = 180;
export const PROC_TILES_PER_SHEET = PROC_ATLAS_COLS * PROC_ATLAS_ROWS;

type Theme = {
  bg0: string;
  bg1: string;
  ink: string;
  sub: string;
  rule: string;
  glow: string;
};

const THEMES: Record<string, Theme> = {
  gold: {
    bg0: '#16130e',
    bg1: '#0c0b10',
    ink: '#f1e7d0',
    sub: '#c8ae70',
    rule: 'rgba(212, 168, 67, 0.38)',
    glow: 'rgba(212, 168, 67, 0.13)',
  },
  sage: {
    bg0: '#101816',
    bg1: '#0a0d10',
    ink: '#e7eee9',
    sub: '#9bc0a8',
    rule: 'rgba(143, 176, 152, 0.38)',
    glow: 'rgba(143, 176, 152, 0.13)',
  },
  violet: {
    bg0: '#15121d',
    bg1: '#0a0910',
    ink: '#ebe7f2',
    sub: '#b6a8d9',
    rule: 'rgba(155, 142, 196, 0.38)',
    glow: 'rgba(155, 142, 196, 0.13)',
  },
};

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      line = word;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (line && lines.length < maxLines) {
    let tail = line;
    const usedWords = lines.join(' ').split(/\s+/).filter(Boolean).length + line.split(/\s+/).filter(Boolean).length;
    if (usedWords < words.length) tail += '…';
    while (tail.length > 3 && ctx.measureText(tail).width > maxWidth) {
      tail = tail.slice(0, -2).trimEnd() + '…';
    }
    lines.push(tail);
  }
  return lines;
}

/** Draw an architectural archival title slide into a 16:9 tile cell of a canvas. */
export function drawArchivalPlate(
  ctx: CanvasRenderingContext2D,
  item: OverviewGalleryItem,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const theme = THEMES[item.accent] ?? THEMES.gold;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  const grad = ctx.createLinearGradient(x, y, x + w, y + h);
  grad.addColorStop(0, theme.bg0);
  grad.addColorStop(1, theme.bg1);
  ctx.fillStyle = grad;
  ctx.fillRect(x, y, w, h);

  // Quiet radial illumination echoing the captured NotebookLM slide aesthetic.
  const rad = ctx.createRadialGradient(x + w * 0.5, y + h * 0.42, w * 0.04, x + w * 0.5, y + h * 0.42, w * 0.56);
  rad.addColorStop(0, theme.glow);
  rad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = rad;
  ctx.fillRect(x, y, w, h);

  // Subtle architectural arch watermark centered behind typography.
  const archW = w * 0.3;
  const archR = archW * 0.5;
  const archX = x + w * 0.5;
  const archTop = y + h * 0.14;
  const archBot = y + h * 0.9;
  ctx.strokeStyle = theme.rule;
  ctx.globalAlpha = 0.24;
  ctx.lineWidth = Math.max(1, w / 360);
  ctx.beginPath();
  ctx.moveTo(archX - archR, archBot);
  ctx.lineTo(archX - archR, archTop + archR);
  ctx.arc(archX, archTop + archR, archR, Math.PI, 0, false);
  ctx.lineTo(archX + archR, archBot);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Fine inset museum mat border.
  const pad = Math.round(w * 0.04);
  ctx.strokeStyle = theme.rule;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + pad, y + pad, w - pad * 2, h - pad * 2);

  // Top eyebrow.
  ctx.fillStyle = theme.sub;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.font = `500 ${Math.round(h * 0.056)}px "JetBrains Mono", monospace`;
  const eyebrow = (item.collection || 'VISUAL OVERVIEW').toUpperCase().slice(0, 26);
  ctx.fillText(eyebrow, x + pad * 2, y + pad * 1.9);

  ctx.textAlign = 'right';
  const formatTag = item.pptx ? 'PDF · PPTX' : 'PDF';
  ctx.fillText(formatTag, x + w - pad * 2, y + pad * 1.9);

  // Title.
  ctx.fillStyle = theme.ink;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const titleSize = Math.round(h * (item.title.length > 48 ? 0.102 : item.title.length > 28 ? 0.12 : 0.135));
  ctx.font = `400 ${titleSize}px "Cormorant Garamond", Georgia, serif`;
  const lines = wrapLines(ctx, item.title, w * 0.78, 3);
  const lineH = titleSize * 1.15;
  const startY = y + h * 0.49 - ((lines.length - 1) * lineH) * 0.5;
  lines.forEach((ln, idx) => ctx.fillText(ln, x + w * 0.5, startY + idx * lineH));

  // Bottom provenance bar.
  ctx.fillStyle = theme.sub;
  ctx.globalAlpha = 0.85;
  ctx.textBaseline = 'bottom';
  ctx.font = `400 ${Math.round(h * 0.052)}px "Inter", system-ui, sans-serif`;
  ctx.textAlign = 'left';
  const author = (item.author && item.author !== 'Unknown' ? item.author : 'Acuity Institute').slice(0, 32);
  ctx.fillText(author, x + pad * 2, y + h - pad * 1.75);

  ctx.textAlign = 'right';
  ctx.font = `500 ${Math.round(h * 0.05)}px "JetBrains Mono", monospace`;
  ctx.fillText(`${item.pages} SLIDES`, x + w - pad * 2, y + h - pad * 1.75);

  ctx.restore();
}
