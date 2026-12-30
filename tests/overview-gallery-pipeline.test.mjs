import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const SCRIPT = path.resolve('scripts/generate-overview-gallery.py');

function makeSyntheticPdf(outFile, colors) {
  // Build a valid multi-page widescreen 16:9 PDF using Pillow so pypdfium2 can rasterize real pages.
  const py = `
from PIL import Image, ImageDraw
import json, sys
out_file = sys.argv[1]
colors = json.loads(sys.argv[2])
pages = []
for i, hex_c in enumerate(colors):
    img = Image.new("RGB", (640, 360), hex_c)
    draw = ImageDraw.Draw(img)
    draw.rectangle((40, 40, 600, 320), outline="#fafafa", width=4)
    draw.text((80, 150), f"Slide {i + 1}", fill="#fafafa")
    pages.append(img)
pages[0].save(out_file, "PDF", save_all=True, append_images=pages[1:])
`;
  execFileSync('python3', ['-c', py, outFile, JSON.stringify(colors)], { stdio: 'pipe' });
}

test('select_sample_pages picks deterministic representative slides', () => {
  const py = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("gog", ${JSON.stringify(SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
print(json.dumps({
  "p1": mod.select_sample_pages(1),
  "p4": mod.select_sample_pages(4),
  "p6": mod.select_sample_pages(6),
  "p12": mod.select_sample_pages(12),
  "p19": mod.select_sample_pages(19),
}))
`;
  const result = JSON.parse(execFileSync('python3', ['-c', py], { encoding: 'utf8' }));
  assert.deepEqual(result.p1, [1]);
  assert.deepEqual(result.p4, [1, 2, 3, 4]);
  assert.deepEqual(result.p6, [1, 2, 3, 4, 5, 6]);
  assert.equal(result.p12.length, 6);
  assert.equal(result.p12[0], 1);
  assert.equal(result.p12.at(-1), 12);
  assert.equal(new Set(result.p12).size, 6);
  assert.equal(result.p19.length, 6);
  assert.equal(result.p19[0], 1);
  assert.equal(result.p19.at(-1), 19);
  assert.equal(new Set(result.p19).size, 6);
});

test('Capture pipeline produces verified 16:9 WebP hero, 3x2 strip, atlas, and palette; reruns are incremental', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acuity-gallery-pipe-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pdfDir = path.join(tmp, 'pdfs');
  const artDir = path.join(tmp, 'art');
  const cacheDir = path.join(tmp, 'cache');
  fs.mkdirSync(pdfDir, { recursive: true });

  const tempPdf = path.join(tmp, 'raw.pdf');
  const paletteSlides = ['#2a4d42', '#704523', '#2e3f60', '#5a3a5e', '#4c5c2e', '#6e322a', '#243a42', '#4a3d2b'];
  makeSyntheticPdf(tempPdf, paletteSlides);
  const bytes = fs.readFileSync(tempPdf);
  const sha = createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(pdfDir, `${sha}.pdf`), bytes);

  const overviewsPath = path.join(tmp, 'overviews.json');
  const cataloguePath = path.join(tmp, 'catalogue.json');
  const registryPath = path.join(tmp, 'registry.json');
  const manifestPath = path.join(tmp, 'manifest.json');
  const clientManifestPath = path.join(tmp, 'client-manifest.json');

  fs.writeFileSync(overviewsPath, JSON.stringify({
    version: 1,
    overviews: [{
      id: 'overview-synthetic-test',
      title: 'Synthetic Test — visual overview',
      sourceBookIds: ['synthetic-test'],
      resourceRole: 'visual-overview',
      language: 'English',
      pages: paletteSlides.length,
      imageOnly: true,
      assets: [{ format: 'pdf', url: `/library/overviews/synthetic-test/${sha.slice(0, 12)}.pdf`, bytes: bytes.length, sha256: sha }],
    }],
  }));
  fs.writeFileSync(cataloguePath, '[]');
  fs.writeFileSync(registryPath, JSON.stringify({ version: 1, assets: [] }));

  const args = [
    SCRIPT,
    '--overviews', overviewsPath,
    '--catalogue', cataloguePath,
    '--registry', registryPath,
    '--manifest', manifestPath,
    '--client-manifest', clientManifestPath,
    '--local-art-dir', artDir,
    '--cache-dir', cacheDir,
    '--local-pdf-dir', pdfDir,
    '--emit-local-strips',
  ];

  execFileSync('python3', args, { encoding: 'utf8' });

  const full = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const client = JSON.parse(fs.readFileSync(clientManifestPath, 'utf8'));
  assert.equal(full.sheets.length, 1);
  assert.equal(client.sheets.length, 1);
  assert.equal(full.sheets[0].cols, 8);
  assert.equal(full.sheets[0].rows, 1);

  const item = full.items[sha];
  assert.ok(item);
  assert.equal(item.pages, 8);
  assert.equal(item.samplePages.length, 6);
  assert.equal(item.samplePages[0], 1);
  assert.equal(item.samplePages.at(-1), 8);
  assert.equal(item.palette.length, 2);
  for (const hex of item.palette) assert.match(hex, /^#[0-9a-f]{6}$/);

  const dimsPy = `
from PIL import Image
import json, sys
out = {}
for label, p in zip(["hero", "strip", "atlas"], sys.argv[1:]):
    with Image.open(p) as im:
        out[label] = list(im.size)
print(json.dumps(out))
`;
  const atlasFile = path.join(artDir, path.basename(full.sheets[0].file));
  const dims = JSON.parse(execFileSync('python3', [
    '-c', dimsPy,
    path.join(artDir, 'hero', `${sha}.webp`),
    path.join(artDir, 'strip', `${sha}.webp`),
    atlasFile,
  ], { encoding: 'utf8' }));
  assert.deepEqual(dims.hero, [1280, 720]);
  assert.deepEqual(dims.strip, [1920, 720]);
  assert.deepEqual(dims.atlas, [3840, 270]);

  // Second run must be a no-op (pending: 0).
  const rerunOut = execFileSync('python3', args, { encoding: 'utf8' });
  assert.match(rerunOut, /"pending": 0/);

  // Tampered PDF bytes must fail SHA-256 verification.
  const badDir = path.join(tmp, 'bad');
  const badPdfDir = path.join(tmp, 'bad-pdfs');
  fs.mkdirSync(badPdfDir, { recursive: true });
  fs.writeFileSync(path.join(badPdfDir, `${sha}.pdf`), Buffer.from('%PDF-1.7\ntampered'));
  assert.throws(() => {
    execFileSync('python3', [
      SCRIPT,
      '--overviews', overviewsPath,
      '--catalogue', cataloguePath,
      '--registry', registryPath,
      '--manifest', path.join(badDir, 'm.json'),
      '--client-manifest', path.join(badDir, 'c.json'),
      '--local-art-dir', path.join(badDir, 'art'),
      '--cache-dir', path.join(badDir, 'cache'),
      '--local-pdf-dir', badPdfDir,
      '--force',
    ], { stdio: 'pipe' });
  });
});

test('Pipeline exports first-slide 1280x720 PNG and hydrates missing cache tiles from local strips without reading PDFs', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acuity-gallery-hydrate-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pdfDir = path.join(tmp, 'pdfs');
  const artDir = path.join(tmp, 'art');
  const cacheDir = path.join(tmp, 'cache');
  const pngDir = path.join(tmp, 'first-slides');
  fs.mkdirSync(pdfDir, { recursive: true });

  const tempPdf = path.join(tmp, 'raw.pdf');
  const paletteSlides = ['#1d3557', '#457b9d', '#2a9d8f', '#e9c46a'];
  makeSyntheticPdf(tempPdf, paletteSlides);
  const bytes = fs.readFileSync(tempPdf);
  const sha = createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(pdfDir, `${sha}.pdf`), bytes);

  const overviewsPath = path.join(tmp, 'overviews.json');
  const cataloguePath = path.join(tmp, 'catalogue.json');
  const registryPath = path.join(tmp, 'registry.json');
  const manifestPath = path.join(tmp, 'manifest.json');
  const clientManifestPath = path.join(tmp, 'client-manifest.json');

  fs.writeFileSync(overviewsPath, JSON.stringify({
    version: 1,
    overviews: [{
      id: 'overview-png-hydrate',
      title: 'PNG Hydrate Test — visual overview',
      sourceBookIds: ['png-hydrate'],
      resourceRole: 'visual-overview',
      language: 'English',
      pages: paletteSlides.length,
      imageOnly: true,
      assets: [{ format: 'pdf', url: `/library/overviews/png-hydrate/${sha.slice(0, 12)}.pdf`, bytes: bytes.length, sha256: sha }],
    }],
  }));
  fs.writeFileSync(cataloguePath, '[]');
  fs.writeFileSync(registryPath, JSON.stringify({ version: 1, assets: [] }));

  const baseArgs = [
    SCRIPT,
    '--overviews', overviewsPath,
    '--catalogue', cataloguePath,
    '--registry', registryPath,
    '--manifest', manifestPath,
    '--client-manifest', clientManifestPath,
    '--local-art-dir', artDir,
    '--cache-dir', cacheDir,
    '--strips-only',
  ];

  execFileSync('python3', [...baseArgs, '--local-pdf-dir', pdfDir, '--export-first-slide-png-dir', pngDir], { encoding: 'utf8' });

  const pngPath = path.join(pngDir, `${sha}.png`);
  assert.ok(fs.existsSync(pngPath), 'Expected exported Slide 1 PNG');
  const pngDims = JSON.parse(execFileSync('python3', [
    '-c',
    'from PIL import Image; import json, sys; im = Image.open(sys.argv[1]); print(json.dumps([im.format, list(im.size)]))',
    pngPath,
  ], { encoding: 'utf8' }));
  assert.deepEqual(pngDims, ['PNG', [1280, 720]]);

  // Delete cacheDir and remove PDFs entirely: rerun must hydrate tile from strip/<sha>.webp with pending: 0.
  fs.rmSync(cacheDir, { recursive: true, force: true });
  fs.rmSync(pdfDir, { recursive: true, force: true });
  const rerunOut = execFileSync('python3', baseArgs, { encoding: 'utf8' });
  assert.match(rerunOut, /"pending": 0/);
  assert.ok(fs.existsSync(path.join(cacheDir, 'tiles', `${sha}.webp`)), 'Expected hydrated tile in cacheDir');
});

