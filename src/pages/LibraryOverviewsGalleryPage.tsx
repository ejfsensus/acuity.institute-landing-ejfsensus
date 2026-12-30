import { startTransition, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Clock,
  Compass,
  Globe,
  Hexagon,
  Layers,
  LayoutGrid,
  List,
  Minus,
  Plus,
  Presentation,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { books as bundledBooks, mergeBundledAudio, mergeCatalogueWithBundled } from '../data/library';
import { fetchPublicLibraryUpdate } from '../data/publicLibrary';
import {
  buildOverviewGalleryItems,
  bundledGalleryManifest,
  filterGalleryItems,
  formatGalleryStats,
  getGalleryCollections,
  type GalleryFormatFilter,
  type GalleryMode,
  type GalleryScope,
  type OverviewGalleryItem,
  type TimelineBasis,
} from '../data/libraryOverviewsGallery';
import AudioPlayerModal from '../components/AudioPlayerModal';
import PdfReader from '../components/PdfReader';
import { stopSynopsis } from '../components/synopsisPlayer';
import { useOptionalLibrarian } from '../components/librarian/LibrarianContext';
import OverviewWorldCanvas from './overviews/OverviewWorldCanvas';
import OverviewStagePanel from './overviews/OverviewStagePanel';
import { type ConstellationCluster } from './overviews/constellationLayout';
import { buildTimelineLayout } from './overviews/timelineLayout';
import { startLiveSlideSampler } from './overviews/liveSlideSampler';
import '../components/library.css';
import './libraryOverviewsGallery.css';

const numberFmt = new Intl.NumberFormat('en');

function parseMode(raw: string | null): GalleryMode {
  if (raw === 'exhibition' || raw === 'timeline' || raw === 'constellations') return raw;
  return 'world';
}

function recordSummary(item: OverviewGalleryItem) {
  return {
    id: item.sourceBook.id,
    title: item.sourceBook.title,
    author: item.sourceBook.author || undefined,
    translator: item.sourceBook.translator || undefined,
    period: item.sourceBook.period || undefined,
    collection: item.sourceBook.collection || undefined,
    shortDescription: item.sourceBook.shortDescription || item.sourceBook.description?.slice(0, 220),
    ttsUrl: item.sourceBook.ttsUrl,
    hasAudio: Boolean(item.sourceBook.audio),
  };
}

function FallbackGalleryGrid({
  items,
  onSelect,
}: {
  items: OverviewGalleryItem[];
  onSelect: (item: OverviewGalleryItem) => void;
}) {
  return (
    <div className="overview-fallback-grid" role="list" aria-label="Visual overviews gallery index">
      {items.map((item, idx) => {
        const sheet = item.captured && item.sheet !== undefined ? bundledGalleryManifest.sheets[item.sheet] : undefined;
        const tile = item.tile ?? 0;
        const bgStyle =
          sheet && item.captured
            ? {
                backgroundImage: `url(${sheet.file})`,
                backgroundSize: `${sheet.cols * 100}% ${sheet.rows * 100}%`,
                backgroundPosition: `${((tile % sheet.cols) * 100) / Math.max(1, sheet.cols - 1)}% ${
                  (Math.floor(tile / sheet.cols) * 100) / Math.max(1, sheet.rows - 1)
                }%`,
              }
            : {
                background: `radial-gradient(ellipse at 50% 40%, ${item.palette[0]}33, #111019 72%)`,
              };
        return (
          <article key={item.id} role="listitem" className="overview-fallback-card">
            <button type="button" onClick={() => onSelect(item)} aria-label={`Inspect ${item.title}`}>
              <div className="overview-fallback-thumb" style={bgStyle}>
                {!sheet && (
                  <div className="overview-fallback-plate">
                    <span className="overview-fallback-num">{String(idx + 1).padStart(3, '0')}</span>
                    <strong dir="auto">{item.title}</strong>
                  </div>
                )}
              </div>
              <div className="overview-fallback-meta">
                <span>{item.collection}</span>
                <h3 dir="auto">{item.title}</h3>
                <p>
                  {item.pages} slides{item.pptx ? ' · PDF + PPTX' : ' · PDF'}
                </p>
              </div>
            </button>
          </article>
        );
      })}
    </div>
  );
}

export default function LibraryOverviewsGalleryPage() {
  const [books, setBooks] = useState(bundledBooks);
  const [searchParams, setSearchParams] = useSearchParams();
  const [hoveredItem, setHoveredItem] = useState<OverviewGalleryItem | null>(null);
  const [hoveredCluster, setHoveredCluster] = useState<ConstellationCluster | null>(null);
  const [centerItem, setCenterItem] = useState<OverviewGalleryItem | null>(null);
  const [expandedConstellation, setExpandedConstellation] = useState<string | null>(null);
  const [webglUnavailable, setWebglUnavailable] = useState(false);
  const [indexOpen, setIndexOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [audioOpen, setAudioOpen] = useState(false);
  const [resetSignal, setResetSignal] = useState(0);
  const [zoomSignal, setZoomSignal] = useState({ delta: 0, seq: 0 });
  const [timelineJumpSignal, setTimelineJumpSignal] = useState({ u: 0.48, seq: 0 });
  const [exhibitionStepSignal, setExhibitionStepSignal] = useState({ delta: 0, seq: 0 });
  const [slideIndex, setSlideIndex] = useState(0);

  // Live PDF.js chapter sampler state for uncaptured decks focused on Stage.
  const [liveCanvas, setLiveCanvas] = useState<HTMLCanvasElement | null>(null);
  const [liveVersion, setLiveVersion] = useState(0);
  const [liveStatus, setLiveStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [liveProgress, setLiveProgress] = useState({ loaded: 0, total: 6 });
  const samplerCancelRef = useRef<(() => void) | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Background live R2 catalogue hydration (zero redeploy updates).
  useEffect(() => {
    const host = window.location.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1') return;
    const controller = new AbortController();
    void fetchPublicLibraryUpdate(controller.signal)
      .then(remote => {
        if (!remote) return;
        startTransition(() => {
          setBooks(mergeBundledAudio(mergeCatalogueWithBundled(remote.books, bundledBooks).books, bundledBooks));
        });
      })
      .catch(() => {
        /* Bundled verified catalogue remains available offline. */
      });
    return () => controller.abort();
  }, []);

  const mode = parseMode(searchParams.get('mode'));
  const timelineBasis: TimelineBasis = searchParams.get('basis') === 'publication' ? 'publication' : 'content';
  const scopeParam = searchParams.get('scope');
  const scope: GalleryScope =
    scopeParam === 'overviews' ? 'overviews' : scopeParam === 'presentations' ? 'presentations' : 'all';
  const collection = searchParams.get('collection') || 'all';
  const format: GalleryFormatFilter = searchParams.get('format') === 'pptx' ? 'pptx' : 'all';
  const query = searchParams.get('q') ?? '';
  const deferredQuery = useDeferredValue(query);
  const focusedId = searchParams.get('overview');
  const readerParam = searchParams.get('reader');
  const readerSlideParam = Number(searchParams.get('slide') || '1');

  const allItems = useMemo(() => buildOverviewGalleryItems(books, bundledGalleryManifest), [books]);
  const collections = useMemo(() => getGalleryCollections(allItems, scope), [allItems, scope]);
  const filteredItems = useMemo(
    () => filterGalleryItems(allItems, { scope, collection, format, query: deferredQuery }),
    [allItems, scope, collection, format, deferredQuery],
  );
  const stats = useMemo(() => formatGalleryStats(filteredItems), [filteredItems]);
  const timelineBands = useMemo(
    () => (mode === 'timeline' ? buildTimelineLayout(filteredItems, timelineBasis).bands : []),
    [mode, filteredItems, timelineBasis],
  );
  const expandedClusterCount = useMemo(
    () =>
      expandedConstellation
        ? filteredItems.filter(it => (it.constellation || it.collection) === expandedConstellation).length
        : 0,
    [expandedConstellation, filteredItems],
  );

  const focusedItem = useMemo(
    () => (focusedId ? allItems.find(it => it.id === focusedId) ?? null : null),
    [allItems, focusedId],
  );
  const focusedIndex = useMemo(() => {
    if (!focusedItem) return -1;
    const idx = filteredItems.findIndex(it => it.id === focusedItem.id);
    return idx >= 0 ? idx : 0;
  }, [filteredItems, focusedItem]);

  const readerOpen = Boolean(focusedItem && (readerParam === 'present' || readerParam === 'pdf'));

  // Collapse constellation expansion whenever mode or filters change.
  useEffect(() => {
    setExpandedConstellation(null);
    setHoveredCluster(null);
    setHoveredItem(null);
  }, [mode, scope, collection, format, deferredQuery]);

  const updateParams = useCallback(
    (changes: Record<string, string | null>, replace = false) => {
      setSearchParams(prev => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(changes)) {
          if (v) next.set(k, v);
          else next.delete(k);
        }
        return next;
      }, { replace });
    },
    [setSearchParams],
  );

  const selectItem = useCallback(
    (item: OverviewGalleryItem) => {
      stopSynopsis();
      setIndexOpen(false);
      setFiltersOpen(false);
      setSlideIndex(0);
      setAudioOpen(false);
      updateParams({ overview: item.id, reader: null, slide: null });
    },
    [updateParams],
  );

  const closeStage = useCallback(() => {
    samplerCancelRef.current?.();
    samplerCancelRef.current = null;
    setLiveCanvas(null);
    setLiveVersion(0);
    setLiveStatus('idle');
    setAudioOpen(false);
    updateParams({ overview: null, reader: null, slide: null });
  }, [updateParams]);

  const triggerLiveSample = useCallback((item: OverviewGalleryItem) => {
    samplerCancelRef.current?.();
    setLiveCanvas(null);
    setLiveVersion(0);
    setLiveStatus('loading');
    setLiveProgress({ loaded: 0, total: item.samplePages.length || 6 });
    samplerCancelRef.current = startLiveSlideSampler(
      item.pdf,
      item.samplePages,
      progress => {
        setLiveCanvas(progress.canvas);
        setLiveVersion(v => v + 1);
        setLiveProgress({ loaded: progress.loaded, total: progress.total });
        if (progress.loaded >= 1) setLiveStatus(progress.loaded >= progress.total ? 'ready' : 'loading');
      },
      () => setLiveStatus('error'),
    );
  }, []);

  useEffect(() => {
    samplerCancelRef.current?.();
    samplerCancelRef.current = null;
    setLiveCanvas(null);
    setLiveVersion(0);
    setSlideIndex(0);
    if (!focusedItem) {
      setLiveStatus('idle');
      return;
    }
    if (focusedItem.stripUrl) {
      setLiveStatus('ready');
    } else {
      setLiveStatus('idle');
    }
    return () => {
      samplerCancelRef.current?.();
      samplerCancelRef.current = null;
    };
  }, [focusedItem]);

  // Global keyboard shortcuts: '/' focuses search, Escape unwinds Reader/Index/Stage/Constellation, Arrows scrub chapters on Stage.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (readerOpen || audioOpen) return;
      if (e.target instanceof HTMLElement && e.target.closest('input,select,textarea')) {
        if (e.key === 'Escape') (e.target as HTMLElement).blur();
        return;
      }
      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === 'Escape') {
        if (indexOpen) setIndexOpen(false);
        else if (focusedItem) closeStage();
        else if (expandedConstellation) setExpandedConstellation(null);
      } else if (focusedItem) {
        const maxSlide = Math.max(0, (focusedItem.samplePages.length || 1) - 1);
        const hasStrip = Boolean(focusedItem.stripUrl || liveVersion > 0);
        if (hasStrip && e.key === 'ArrowRight') setSlideIndex(s => Math.min(maxSlide, s + 1));
        else if (hasStrip && e.key === 'ArrowLeft') setSlideIndex(s => Math.max(0, s - 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [readerOpen, audioOpen, indexOpen, focusedItem, expandedConstellation, closeStage, liveVersion]);

  useEffect(() => {
    if (readerOpen || audioOpen) stopSynopsis();
  }, [readerOpen, audioOpen]);

  // Eve Librarian integration
  const librarian = useOptionalLibrarian();
  const setLibrarianContext = librarian?.setContext;
  const setLibrarianSuppressed = librarian?.setSuppressed;
  const registerRecordHandler = librarian?.registerRecordHandler;

  useEffect(() => {
    if (!setLibrarianContext) return;
    setLibrarianContext({
      route: 'library-overviews',
      url: window.location.href,
      view: webglUnavailable || indexOpen ? 'index' : mode,
      timelineMode: mode === 'timeline' ? timelineBasis : undefined,
      collection: collection === 'all' ? undefined : collection,
      format: format === 'all' ? undefined : format,
      searchQuery: deferredQuery.trim() || undefined,
      record: focusedItem ? recordSummary(focusedItem) : undefined,
    });
  }, [setLibrarianContext, webglUnavailable, indexOpen, mode, timelineBasis, collection, format, deferredQuery, focusedItem]);

  useEffect(() => {
    if (!setLibrarianSuppressed) return;
    setLibrarianSuppressed(Boolean(focusedItem || readerOpen || audioOpen));
    return () => setLibrarianSuppressed(false);
  }, [setLibrarianSuppressed, focusedItem, readerOpen, audioOpen]);

  useEffect(() => {
    if (!registerRecordHandler) return;
    registerRecordHandler(id => {
      const target = allItems.find(it => it.sourceBookId === id || it.id === id);
      if (target) selectItem(target);
    });
    return () => registerRecordHandler(undefined);
  }, [registerRecordHandler, allItems, selectItem]);

  const askLibrarian =
    librarian && focusedItem
      ? () => {
          librarian.openWidget({ mode: 'chat', record: recordSummary(focusedItem) });
        }
      : undefined;

  const hasStrip = Boolean(focusedItem?.stripUrl || liveVersion > 0);
  const currentSlideNum = focusedItem?.samplePages[Math.min(slideIndex, Math.max(0, (focusedItem.samplePages.length || 1) - 1))] ?? 1;

  const prevDeck = () => {
    if (focusedIndex > 0 && filteredItems[focusedIndex - 1]) selectItem(filteredItems[focusedIndex - 1]);
  };
  const nextDeck = () => {
    if (focusedIndex >= 0 && focusedIndex < filteredItems.length - 1 && filteredItems[focusedIndex + 1]) {
      selectItem(filteredItems[focusedIndex + 1]);
    }
  };

  const activeDateFor = (item: OverviewGalleryItem) =>
    timelineBasis === 'publication' ? item.publicationDateLabel : item.contentDateLabel;

  return (
    <div className={`overview-gallery-shell ${focusedItem ? 'is-stage-open' : ''}`}>
      <a className="overview-skip" href="#overview-index-trigger">
        Skip to accessible index
      </a>

      {/* Interactive 3D WebGL Canvas (single renderer) or responsive CSS fallback */}
      {!webglUnavailable ? (
        <OverviewWorldCanvas
          items={filteredItems}
          allItems={allItems}
          manifest={bundledGalleryManifest}
          mode={mode}
          timelineBasis={timelineBasis}
          expandedConstellation={expandedConstellation}
          focusedItem={focusedItem}
          slideIndex={slideIndex}
          liveStripCanvas={liveCanvas}
          liveStripVersion={liveVersion}
          resetSignal={resetSignal}
          zoomSignal={zoomSignal}
          timelineJumpSignal={timelineJumpSignal}
          exhibitionStepSignal={exhibitionStepSignal}
          onSelectItem={selectItem}
          onHoverItem={setHoveredItem}
          onHoverClusterChange={setHoveredCluster}
          onExpandConstellation={setExpandedConstellation}
          onCenterItemChange={setCenterItem}
          onWebglUnavailable={() => setWebglUnavailable(true)}
        />
      ) : (
        <main id="main" className="overview-fallback-main">
          <div className="overview-fallback-banner">
            <Presentation size={18} aria-hidden="true" />
            <span>3D WebGL acceleration is unavailable in this browser. Showing the interactive visual index.</span>
          </div>
          <FallbackGalleryGrid items={filteredItems} onSelect={selectItem} />
        </main>
      )}

      {/* Minimalist Top Exhibition Chrome */}
      <header className="overview-topbar">
        <div className="overview-topbar-left">
          <Link to="/library/" className="overview-brand" aria-label="Back to Acuity Open Library">
            <Hexagon size={20} strokeWidth={1.3} aria-hidden="true" />
            <span>
              ACUITY <small>VISUAL OVERVIEWS</small>
            </span>
          </Link>
          <span className="overview-topbar-sep" aria-hidden="true" />
          <Link to="/library/" className="overview-nav-link">
            <BookOpen size={14} aria-hidden="true" />
            <span>Library</span>
          </Link>
          <Link to="/library/timeline/?layout=atlas&amp;view=content" className="overview-nav-link">
            <Compass size={14} aria-hidden="true" />
            <span>Atlas of Ages</span>
          </Link>
        </div>

        <div className="overview-topbar-controls">
          <label className="overview-search">
            <Search size={15} aria-hidden="true" />
            <span className="sr-only">Search visual overviews</span>
            <input
              ref={searchInputRef}
              type="search"
              placeholder="Search decks, traditions… (/)"
              value={query}
              onChange={e => updateParams({ q: e.target.value || null }, true)}
            />
            {query && (
              <button type="button" aria-label="Clear search" onClick={() => updateParams({ q: null }, true)}>
                <X size={14} />
              </button>
            )}
          </label>

          <button
            type="button"
            className={`overview-pill-btn ${filtersOpen ? 'is-active' : ''}`}
            aria-expanded={filtersOpen}
            aria-controls="overview-filter-popover"
            onClick={() => setFiltersOpen(v => !v)}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            <span>Filters</span>
            {(collection !== 'all' || format === 'pptx' || scope !== 'all') && (
              <span className="overview-filter-dot" aria-hidden="true" />
            )}
          </button>

          <button
            id="overview-index-trigger"
            type="button"
            className={`overview-pill-btn ${indexOpen ? 'is-active' : ''}`}
            aria-expanded={indexOpen}
            onClick={() => setIndexOpen(v => !v)}
          >
            {indexOpen ? <LayoutGrid size={14} aria-hidden="true" /> : <List size={14} aria-hidden="true" />}
            <span>Index</span>
          </button>
        </div>
      </header>

      {/* Timeline Top Sub-Bar: Date Basis Toggle + Era Quick Jumps */}
      {mode === 'timeline' && !focusedItem && !webglUnavailable && (
        <nav className="overview-timeline-bar" aria-label="Timeline controls">
          <div className="overview-timeline-basis" role="group" aria-label="Date basis">
            <button
              type="button"
              aria-pressed={timelineBasis === 'content'}
              onClick={() => updateParams({ basis: null })}
            >
              Era covered
            </button>
            <button
              type="button"
              aria-pressed={timelineBasis === 'publication'}
              onClick={() => updateParams({ basis: 'publication' })}
            >
              Publication
            </button>
          </div>
          <div className="overview-timeline-eras">
            {timelineBands.map(band => (
              <button
                key={band.id}
                type="button"
                title={`${band.label} (${band.count} decks)`}
                onClick={() => setTimelineJumpSignal(prev => ({ u: band.uMid, seq: prev.seq + 1 }))}
              >
                {band.shortLabel}
              </button>
            ))}
          </div>
        </nav>
      )}

      {/* Expanded Constellation Breadcrumb */}
      {mode === 'constellations' && expandedConstellation && !focusedItem && !webglUnavailable && (
        <div className="overview-constellation-breadcrumb" role="region" aria-label="Expanded constellation">
          <button
            type="button"
            className="overview-breadcrumb-back"
            onClick={() => setExpandedConstellation(null)}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span>All constellations</span>
          </button>
          <span className="overview-breadcrumb-title">{expandedConstellation}</span>
          <span className="overview-breadcrumb-count">{expandedClusterCount} decks</span>
        </div>
      )}

      {/* Collapsible Filter Popover */}
      {filtersOpen && (
        <div id="overview-filter-popover" className="overview-filter-popover" role="region" aria-label="Gallery filters">
          <div className="overview-filter-row">
            <span className="overview-filter-label">Corpus</span>
            <div className="overview-seg">
              <button
                type="button"
                aria-pressed={scope === 'all'}
                onClick={() => updateParams({ scope: null, collection: null })}
              >
                All decks
              </button>
              <button
                type="button"
                aria-pressed={scope === 'overviews'}
                onClick={() => updateParams({ scope: 'overviews', collection: null })}
              >
                Visual overviews
              </button>
              <button
                type="button"
                aria-pressed={scope === 'presentations'}
                onClick={() => updateParams({ scope: 'presentations', collection: null })}
              >
                Research decks
              </button>
            </div>
          </div>

          <div className="overview-filter-row">
            <span className="overview-filter-label">Format</span>
            <div className="overview-seg">
              <button
                type="button"
                aria-pressed={format === 'all'}
                onClick={() => updateParams({ format: null })}
              >
                All PDF decks
              </button>
              <button
                type="button"
                aria-pressed={format === 'pptx'}
                onClick={() => updateParams({ format: 'pptx' })}
              >
                PPTX included
              </button>
            </div>
          </div>

          <div className="overview-filter-row">
            <label htmlFor="overview-collection-select" className="overview-filter-label">
              Tradition
            </label>
            <select
              id="overview-collection-select"
              value={collection}
              onChange={e => updateParams({ collection: e.target.value === 'all' ? null : e.target.value })}
            >
              <option value="all">All traditions ({stats.count})</option>
              {collections.map(([name, cnt]) => (
                <option key={name} value={name}>
                  {name} ({cnt})
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {/* World & Constellations Hover Descriptor Card */}
      {!focusedItem && !webglUnavailable && (mode === 'world' || mode === 'constellations') && (
        <div className="overview-hero-caption" aria-hidden="false">
          <h1 className="sr-only">Visual Overviews Gallery — Acuity Open Library</h1>
          {mode === 'constellations' && !expandedConstellation && hoveredCluster ? (
            <div className="overview-hover-card">
              <span className="overview-hover-eyebrow">
                {hoveredCluster.domain} · {hoveredCluster.count} decks
              </span>
              <strong>{hoveredCluster.name}</strong>
              {hoveredCluster.sampleTitles.length > 0 && (
                <p className="overview-hover-desc">{hoveredCluster.sampleTitles.join(' · ')}</p>
              )}
              <span className="overview-hover-cta">Click constellation to expand</span>
            </div>
          ) : hoveredItem ? (
            <div className="overview-hover-card">
              <span className="overview-hover-eyebrow">
                {hoveredItem.constellation}
                {hoveredItem.dateLabel ? ` · ${hoveredItem.dateLabel}` : hoveredItem.period ? ` · ${hoveredItem.period}` : ''}
                {' · '}
                {hoveredItem.pages} slides
                {hoveredItem.pptx ? ' · PDF + PPTX' : ' · PDF'}
              </span>
              <strong dir="auto">{hoveredItem.title}</strong>
              {hoveredItem.author && hoveredItem.author !== 'Unknown' && (
                <span className="overview-hover-author">{hoveredItem.author}</span>
              )}
              {hoveredItem.description && <p className="overview-hover-desc">{hoveredItem.description}</p>}
            </div>
          ) : (
            <p className="overview-hint">
              {mode === 'constellations'
                ? expandedConstellation
                  ? 'Scroll to zoom · Click a deck to inspect slides · Click empty space to return'
                  : 'Scroll to zoom · Click any constellation pile to expand its decks'
                : 'Drag to pan · Scroll to zoom · Hover for description · Click a plate to inspect slides'}
            </p>
          )}
        </div>
      )}

      {/* Exhibition & Timeline Center Spotlight Descriptor Card */}
      {!focusedItem && !webglUnavailable && (mode === 'exhibition' || mode === 'timeline') && (
        <>
          <h1 className="sr-only">Visual Overviews Gallery — Acuity Open Library</h1>
          {centerItem && (
            <div className="overview-center-spotlight" role="region" aria-label="Centered slide deck">
              <button
                type="button"
                className="overview-spotlight-arrow"
                aria-label="Previous deck"
                onClick={() => setExhibitionStepSignal(prev => ({ delta: -1, seq: prev.seq + 1 }))}
              >
                <ChevronLeft size={16} />
              </button>
              <div className="overview-spotlight-body">
                <div className="overview-spotlight-head">
                  <span className="overview-hover-eyebrow">
                    {centerItem.constellation} · {mode === 'timeline' ? activeDateFor(centerItem) : (centerItem.dateLabel || centerItem.period)} · {centerItem.pages} slides
                    {centerItem.pptx ? ' · PDF + PPTX' : ' · PDF'}
                  </span>
                </div>
                <div className="overview-spotlight-title-row">
                  <button
                    type="button"
                    className="overview-spotlight-title"
                    onClick={() => selectItem(centerItem)}
                    dir="auto"
                  >
                    {centerItem.title}
                  </button>
                  <button
                    type="button"
                    className="overview-spotlight-open"
                    onClick={() => selectItem(centerItem)}
                  >
                    Inspect slides
                  </button>
                </div>
                {centerItem.description && <p className="overview-spotlight-desc">{centerItem.description}</p>}
              </div>
              <button
                type="button"
                className="overview-spotlight-arrow"
                aria-label="Next deck"
                onClick={() => setExhibitionStepSignal(prev => ({ delta: 1, seq: prev.seq + 1 }))}
              >
                <ChevronRight size={16} />
              </button>
            </div>
          )}
        </>
      )}

      {/* Focused Deck Stage */}
      {focusedItem && (
        <OverviewStagePanel
          item={focusedItem}
          index={Math.max(0, focusedIndex)}
          total={Math.max(1, filteredItems.length)}
          slideIndex={slideIndex}
          sampleStatus={liveStatus}
          sampleProgress={liveProgress}
          hasStrip={hasStrip}
          onSlideChange={setSlideIndex}
          onPrevDeck={prevDeck}
          onNextDeck={nextDeck}
          onClose={closeStage}
          onOpenReader={(present, page) => {
            updateParams({ reader: present ? 'present' : 'pdf', slide: String(page) });
          }}
          onLoadLiveSlides={() => triggerLiveSample(focusedItem)}
          onOpenAudio={() => {
            stopSynopsis();
            setAudioOpen(true);
          }}
          onAskLibrarian={askLibrarian}
        />
      )}

      {/* Accessible Screen-Reader / Keyboard Index Drawer */}
      {indexOpen && (
        <aside className="overview-index-drawer" role="dialog" aria-label="Accessible deck index">
          <div className="overview-index-head">
            <div>
              <span className="overview-drawer-eyebrow">ACCESSIBLE INDEX</span>
              <h2>{numberFmt.format(stats.count)} slide decks</h2>
            </div>
            <button type="button" aria-label="Close index" onClick={() => setIndexOpen(false)}>
              <X size={18} />
            </button>
          </div>
          <ul className="overview-index-list">
            {filteredItems.map((item, idx) => (
              <li key={item.id}>
                <button type="button" onClick={() => selectItem(item)}>
                  <span className="overview-index-num">{String(idx + 1).padStart(3, '0')}</span>
                  <span className="overview-index-text">
                    <strong dir="auto">{item.title}</strong>
                    <small>
                      {item.constellation} · {item.pages} slides
                      {item.pptx ? ' · PPTX' : ''}
                      {item.captured ? ' · Captured' : ''}
                    </small>
                  </span>
                  {item.captured && <Sparkles size={13} className="overview-captured-mark" aria-hidden="true" />}
                </button>
              </li>
            ))}
          </ul>
          {filteredItems.length === 0 && (
            <div className="overview-index-empty">
              <p>No decks match this filter.</p>
              <button type="button" onClick={() => updateParams({ q: null, collection: null, format: null })}>
                Clear filters
              </button>
            </div>
          )}
        </aside>
      )}

      {/* Chris Kalafatis inspired bottom kinetic spatial mode rail */}
      {!focusedItem && !webglUnavailable && (
        <footer className="overview-bottom-rail">
          <div className="overview-stats" role="status">
            <strong>{numberFmt.format(stats.count)}</strong> decks · {numberFmt.format(stats.slides)} slides ·{' '}
            {numberFmt.format(stats.pptxCount)} PPTX
          </div>

          <nav className="overview-mode-switch" aria-label="Gallery layout modes">
            <button
              type="button"
              aria-pressed={mode === 'world'}
              onClick={() => updateParams({ mode: null })}
            >
              <Globe size={14} aria-hidden="true" />
              <span>World</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === 'exhibition'}
              onClick={() => updateParams({ mode: 'exhibition' })}
            >
              <Presentation size={14} aria-hidden="true" />
              <span>Exhibition</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === 'timeline'}
              onClick={() => updateParams({ mode: 'timeline' })}
            >
              <Clock size={14} aria-hidden="true" />
              <span>Timeline</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === 'constellations'}
              onClick={() => updateParams({ mode: 'constellations' })}
            >
              <Layers size={14} aria-hidden="true" />
              <span>Constellations</span>
            </button>
          </nav>

          <div className="overview-camera-controls">
            <button
              type="button"
              aria-label="Zoom out"
              onClick={() => setZoomSignal(z => ({ delta: 2.2, seq: z.seq + 1 }))}
            >
              <Minus size={14} />
            </button>
            <button
              type="button"
              aria-label="Zoom in"
              onClick={() => setZoomSignal(z => ({ delta: -2.2, seq: z.seq + 1 }))}
            >
              <Plus size={14} />
            </button>
            <button
              type="button"
              aria-label="Reset camera"
              onClick={() => setResetSignal(n => n + 1)}
            >
              <RotateCcw size={14} />
            </button>
          </div>
        </footer>
      )}

      {/* Full-screen PdfReader handoff (supports initialPage from Stage chapter scrubber + PPTX download) */}
      {readerOpen && focusedItem && (
        <PdfReader
          key={`${focusedItem.id}-${readerParam}`}
          book={{
            title: focusedItem.fullTitle,
            pdf: focusedItem.pdf,
            author: focusedItem.kind === 'overview' ? 'Acuity Institute · Visual overview' : focusedItem.author,
            sourceUrl: '',
          }}
          initialPresentation={readerParam === 'present'}
          initialPage={Number.isSafeInteger(readerSlideParam) && readerSlideParam >= 1 ? readerSlideParam : currentSlideNum}
          pptxUrl={focusedItem.pptx}
          documentLabel={
            focusedItem.kind === 'overview'
              ? 'Visual overview · Companion slides'
              : 'Research presentation · Slide deck'
          }
          onClose={() => updateParams({ reader: null, slide: null })}
          onBackToLibrary={() => updateParams({ reader: null, slide: null })}
          onReadSource={
            focusedItem.kind === 'overview'
              ? () => {
                  window.location.href = `/library/?book=${encodeURIComponent(focusedItem.sourceBookId)}`;
                }
              : undefined
          }
        />
      )}

      {/* Companion Audiobook / Explainer video modal */}
      <AudioPlayerModal
        book={audioOpen && focusedItem?.sourceBook.audio ? focusedItem.sourceBook : undefined}
        onClose={() => setAudioOpen(false)}
        onOpenBook={b => {
          setAudioOpen(false);
          window.location.href = `/library/?book=${encodeURIComponent(b.id)}`;
        }}
        openBookLabel="Open source record"
      />
    </div>
  );
}
