import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

import path from 'node:path';

test('Normalized overview gallery dataset covers all 399 overviews, 97 presentations, 11 atlas sheets, and 496 local strips', async () => {
  const result = await build({
    entryPoints: ['src/data/libraryOverviewsGallery.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const mod = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
  const books = JSON.parse(fs.readFileSync('src/data/libraryCatalogueClient.json', 'utf8'));

  const items = mod.buildOverviewGalleryItems(books, mod.bundledGalleryManifest);
  const overviewsOnly = mod.filterGalleryItems(items, { scope: 'overviews', collection: 'all', format: 'all', query: '' });
  const presentationsOnly = mod.filterGalleryItems(items, { scope: 'presentations', collection: 'all', format: 'all', query: '' });
  const allDecks = mod.filterGalleryItems(items, { scope: 'all', collection: 'all', format: 'all', query: '' });
  const pptxOnly = mod.filterGalleryItems(items, { scope: 'overviews', collection: 'all', format: 'pptx', query: '' });

  assert.equal(overviewsOnly.length, 399);
  assert.equal(presentationsOnly.length, 97);
  assert.equal(allDecks.length, 496);
  assert.equal(pptxOnly.length, 345);

  const ovStats = mod.formatGalleryStats(overviewsOnly);
  assert.equal(ovStats.count, 399);
  assert.equal(ovStats.capturedCount, 399);
  assert.equal(ovStats.pptxCount, 345);

  const presStats = mod.formatGalleryStats(presentationsOnly);
  assert.equal(presStats.count, 97);
  assert.equal(presStats.capturedCount, 97);

  const allStats = mod.formatGalleryStats(allDecks);
  assert.equal(allStats.count, 496);
  assert.equal(allStats.capturedCount, 496);
  assert.equal(allStats.slides, 7772);
  assert.equal(allStats.pptxCount, 345);

  assert.equal(mod.bundledGalleryManifest.sheets.length, 11);
  for (const sheet of mod.bundledGalleryManifest.sheets) {
    assert.ok(fs.existsSync(path.join('public', sheet.file)), `Missing atlas sheet: ${sheet.file}`);
  }
  for (const item of allDecks) {
    assert.ok(item.stripUrl, `Missing stripUrl for ${item.id}`);
    assert.ok(fs.existsSync(path.join('public', item.stripUrl)), `Missing strip file: ${item.stripUrl}`);
  }

  // Dual-source variant extraction works cleanly.
  const duals = overviewsOnly.filter(it => it.variantLabel === 'EPUB source' || it.variantLabel === 'PDF source');
  assert.ok(duals.length >= 2);
});

test('OverviewStagePanel renders chapter scrubber dots, PPTX download, and Reader actions', async () => {
  const result = await build({
    entryPoints: ['src/pages/overviews/OverviewStagePanel.tsx'],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    external: ['react', 'react/jsx-runtime', 'react-router-dom'],
    jsx: 'automatic',
    loader: { '.css': 'empty' },
  });
  const require = createRequire(import.meta.url);
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, mod, mod.exports);
  const Panel = mod.exports.default;

  const dataBuild = await build({
    entryPoints: ['src/data/libraryOverviewsGallery.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const dataMod = await import('data:text/javascript;base64,' + Buffer.from(dataBuild.outputFiles[0].text).toString('base64'));
  const books = JSON.parse(fs.readFileSync('src/data/libraryCatalogueClient.json', 'utf8'));
  const items = dataMod.buildOverviewGalleryItems(books, dataMod.bundledGalleryManifest);
  const tao = items.find(it => it.id === 'overview-tao-te-ching-legge');
  assert.ok(tao);

  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(Panel, {
        item: tao,
        index: 0,
        total: 399,
        slideIndex: 0,
        sampleStatus: 'ready',
        sampleProgress: { loaded: 6, total: 6 },
        hasStrip: true,
        onSlideChange: () => {},
        onPrevDeck: () => {},
        onNextDeck: () => {},
        onClose: () => {},
        onOpenReader: () => {},
        onLoadLiveSlides: () => {},
        onOpenAudio: () => {},
      }),
    ),
  );
  assert.match(html, /Tao Te Ching/);
  assert.match(html, /Present overview/);
  assert.match(html, /Open in PDF reader/);
  assert.match(html, /Overview PPTX/);
  assert.match(html, /Overview PDF/);
  assert.match(html, /Slide 1 \/ 12/);
  assert.match(html, /Read source E-Book/);
});

test('LibraryOverviews card includes 3D gallery link without breaking standalone SSR', async () => {
  const result = await build({
    entryPoints: ['src/components/LibraryOverviews.tsx'],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    external: ['react', 'react/jsx-runtime'],
    jsx: 'automatic',
  });
  const require = createRequire(import.meta.url);
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, mod, mod.exports);
  const Component = mod.exports.default;
  const books = JSON.parse(fs.readFileSync('src/data/libraryCatalogue.json', 'utf8'));
  const overview = books.find(b => b.id === 'tao-te-ching-legge').overviews[0];
  const html = renderToStaticMarkup(React.createElement(Component, { overviews: [overview], onOpen: () => {} }));
  assert.match(html, /href="\/library\/overviews\/\?overview=overview-tao-te-ching-legge"/);
  assert.match(html, /Explore in 3D gallery/);
});
