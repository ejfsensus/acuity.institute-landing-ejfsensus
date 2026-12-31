import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

import path from 'node:path';

test('Normalized overview gallery dataset satisfies dynamic invariants, constellation taxonomy, and dual-axis timeline layout', async () => {
  const result = await build({
    entryPoints: ['src/data/libraryOverviewsGallery.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const mod = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
  const tlBuild = await build({
    entryPoints: ['src/pages/overviews/timelineLayout.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const tlMod = await import('data:text/javascript;base64,' + Buffer.from(tlBuild.outputFiles[0].text).toString('base64'));
  const constBuild = await build({
    entryPoints: ['src/pages/overviews/constellationLayout.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const constMod = await import('data:text/javascript;base64,' + Buffer.from(constBuild.outputFiles[0].text).toString('base64'));

  const books = JSON.parse(fs.readFileSync('src/data/libraryCatalogueClient.json', 'utf8'));
  const expectedOverviews = books.reduce((sum, b) => sum + (b.overviews?.filter(o => o.pdf)?.length || 0), 0);
  const expectedPresentations = books.filter(b => b.kind === 'presentation' && b.pdf).length;

  const items = mod.buildOverviewGalleryItems(books, mod.bundledGalleryManifest);
  const overviewsOnly = mod.filterGalleryItems(items, { scope: 'overviews', collection: 'all', format: 'all', query: '' });
  const presentationsOnly = mod.filterGalleryItems(items, { scope: 'presentations', collection: 'all', format: 'all', query: '' });
  const allDecks = mod.filterGalleryItems(items, { scope: 'all', collection: 'all', format: 'all', query: '' });
  const pptxOnly = mod.filterGalleryItems(items, { scope: 'overviews', collection: 'all', format: 'pptx', query: '' });

  assert.equal(overviewsOnly.length, expectedOverviews);
  assert.equal(presentationsOnly.length, expectedPresentations);
  assert.equal(allDecks.length, expectedOverviews + expectedPresentations);
  assert.ok(overviewsOnly.length >= 509);
  assert.ok(presentationsOnly.length >= 97);
  assert.ok(pptxOnly.length >= 447);

  const allStats = mod.formatGalleryStats(allDecks);
  assert.equal(allStats.capturedCount, allDecks.length);

  assert.ok(mod.bundledGalleryManifest.sheets.length >= 13);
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

  // Constellation taxonomy: well-defined balanced clusters, no General bucket.
  const clusterCounts = new Map();
  for (const item of allDecks) {
    assert.ok(item.constellation && item.constellation !== 'General', `Bad constellation for ${item.id}`);
    clusterCounts.set(item.constellation, (clusterCounts.get(item.constellation) ?? 0) + 1);
  }
  assert.ok(clusterCounts.size >= 12 && clusterCounts.size <= 20, `Unexpected cluster count: ${clusterCounts.size}`);
  for (const [name, cnt] of clusterCounts.entries()) {
    assert.ok(cnt >= 10, `Constellation too small: ${name} (${cnt})`);
  }

  // Constellation spatial layout: non-overlapping macro centers + strictly monotonic stack Z.
  const constLayout = constMod.buildConstellationLayout(allDecks);
  assert.equal(constLayout.clusters.length, clusterCounts.size);
  for (let i = 0; i < constLayout.clusters.length; i++) {
    for (let j = i + 1; j < constLayout.clusters.length; j++) {
      const a = constLayout.clusters[i];
      const b = constLayout.clusters[j];
      const dist = Math.hypot(a.cx - b.cx, a.cy - b.cy);
      assert.ok(dist >= 5.0, `Clusters too close: ${a.name} & ${b.name} (${dist.toFixed(2)})`);
    }
  }
  for (const cluster of constLayout.clusters) {
    const visibleSlots = [...constLayout.slots.values()]
      .filter(s => s.clusterName === cluster.name && s.macroVisible)
      .sort((a, b) => a.rankInCluster - b.rankInCluster);
    for (let i = 1; i < visibleSlots.length; i++) {
      assert.ok(visibleSlots[i].macroZ < visibleSlots[i - 1].macroZ, `Non-monotonic stack Z in ${cluster.name}`);
    }
  }

  // Dual-axis Timeline layout: all decks mapped, >= 390 dated, strictly non-decreasing spacedU in [0, 1].
  for (const basis of ['content', 'publication']) {
    const tl = tlMod.buildTimelineLayout(allDecks, basis);
    assert.equal(tl.items.length, allDecks.length);
    assert.ok(tl.datedCount >= 390, `Expected >=390 dated decks on ${basis}, got ${tl.datedCount}`);
    for (let i = 0; i < tl.items.length; i++) {
      const it = tl.items[i];
      assert.ok(it.anchorU >= 0 && it.anchorU <= 1, `anchorU out of range for ${it.id}`);
      assert.ok(it.spacedU >= 0 && it.spacedU <= 1, `spacedU out of range for ${it.id}`);
      if (i > 0) {
        assert.ok(it.spacedU >= tl.items[i - 1].spacedU, `spacedU decreased at ${it.id}`);
      }
    }
  }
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
        total: 606,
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
