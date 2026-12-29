import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Headphones,
  Loader2,
  PlayCircle,
  Presentation,
  Sparkles,
  X,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { audioActionLabel, audioBadgeLabel, isExplainerVideo } from '../../data/library';
import type { OverviewGalleryItem } from '../../data/libraryOverviewsGallery';
import SynopsisButton from '../../components/SynopsisButton';
import { AskAboutRecord } from '../../components/librarian/AskAboutRecord';

export type OverviewStagePanelProps = {
  item: OverviewGalleryItem;
  index: number;
  total: number;
  slideIndex: number;
  sampleStatus: 'ready' | 'loading' | 'idle' | 'error';
  sampleProgress: { loaded: number; total: number };
  hasStrip: boolean;
  onSlideChange: (idx: number) => void;
  onPrevDeck: () => void;
  onNextDeck: () => void;
  onClose: () => void;
  onOpenReader: (present: boolean, page: number) => void;
  onLoadLiveSlides: () => void;
  onOpenAudio: () => void;
  onAskLibrarian?: () => void;
};

export default function OverviewStagePanel({
  item,
  index,
  total,
  slideIndex,
  sampleStatus,
  sampleProgress,
  hasStrip,
  onSlideChange,
  onPrevDeck,
  onNextDeck,
  onClose,
  onOpenReader,
  onLoadLiveSlides,
  onOpenAudio,
  onAskLibrarian,
}: OverviewStagePanelProps) {
  const samplePages = item.samplePages.length ? item.samplePages : [1];
  const currentSlideNumber = samplePages[Math.min(slideIndex, samplePages.length - 1)] ?? 1;
  const pdfMb = item.pdfBytes ? `${(item.pdfBytes / 1024 / 1024).toFixed(1)} MB` : '';
  const audio = item.sourceBook.audio;
  const explainer = isExplainerVideo(audio);

  return (
    <>
      {/* Qiqi-inspired chapter scrubber rail floating beneath the focal 3D plate */}
      <div className="overview-stage-scrubber" role="region" aria-label="Slide chapter preview">
        <button
          type="button"
          className="overview-scrubber-arrow"
          aria-label="Previous chapter slide"
          disabled={!hasStrip || slideIndex <= 0}
          onClick={() => onSlideChange(Math.max(0, slideIndex - 1))}
        >
          <ChevronLeft size={16} />
        </button>

        <div className="overview-scrubber-track" role="tablist" aria-label="Captured slides">
          {samplePages.map((pageNum, idx) => (
            <button
              key={pageNum}
              type="button"
              role="tab"
              aria-selected={idx === slideIndex}
              aria-label={`Slide ${pageNum} of ${item.pages}`}
              disabled={!hasStrip && idx > 0}
              className={`overview-scrubber-dot ${idx === slideIndex ? 'is-active' : ''}`}
              onClick={() => onSlideChange(idx)}
            >
              <span className="overview-scrubber-pip" aria-hidden="true" />
              <span className="overview-scrubber-num">{String(pageNum).padStart(2, '0')}</span>
            </button>
          ))}
        </div>

        <button
          type="button"
          className="overview-scrubber-arrow"
          aria-label="Next chapter slide"
          disabled={!hasStrip || slideIndex >= samplePages.length - 1}
          onClick={() => onSlideChange(Math.min(samplePages.length - 1, slideIndex + 1))}
        >
          <ChevronRight size={16} />
        </button>

        <div className="overview-scrubber-status" role="status">
          {sampleStatus === 'loading' ? (
            <>
              <Loader2 size={13} className="overview-spin" aria-hidden="true" />
              <span>
                Sampling slides {sampleProgress.loaded}/{sampleProgress.total}…
              </span>
            </>
          ) : hasStrip ? (
            <span>
              Slide {currentSlideNumber} / {item.pages}
            </span>
          ) : (
            <button type="button" className="overview-live-sample-btn" onClick={onLoadLiveSlides}>
              <Sparkles size={13} aria-hidden="true" />
              <span>Load live slide previews</span>
            </button>
          )}
        </div>
      </div>

      {/* Guillaume Tomasi / Shader Gallery inspired slide-in museum plate sheet */}
      <aside
        className="overview-stage-drawer"
        role="dialog"
        aria-modal="false"
        aria-labelledby="overview-stage-title"
      >
        <div className="overview-drawer-top">
          <span className="overview-drawer-index">
            {String(index + 1).padStart(3, '0')} / {String(total).padStart(3, '0')}
          </span>
          <div className="overview-drawer-nav">
            <button type="button" aria-label="Previous deck" disabled={index <= 0} onClick={onPrevDeck}>
              <ArrowLeft size={16} />
            </button>
            <button type="button" aria-label="Next deck" disabled={index >= total - 1} onClick={onNextDeck}>
              <ArrowRight size={16} />
            </button>
            <button type="button" className="overview-drawer-close" aria-label="Return to gallery" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </div>

        <p className="overview-drawer-eyebrow">
          {item.collection}
          {item.period ? ` · ${item.period}` : ''}
        </p>

        <h2 id="overview-stage-title" dir="auto">
          {item.title}
        </h2>

        <p className="overview-drawer-byline">
          {item.author && item.author !== 'Unknown' ? item.author : 'Acuity Institute'}
          {item.variantLabel ? ` · ${item.variantLabel}` : ''}
        </p>

        <div className="overview-drawer-meta">
          <span>{item.pages} slides</span>
          <span>{item.language}</span>
          {pdfMb && <span>{pdfMb} PDF</span>}
          {item.pptx && <span className="overview-meta-pptx">PPTX included</span>}
          {!item.pptx && <span>PDF deck</span>}
        </div>

        {item.description && <p className="overview-drawer-desc">{item.description}</p>}

        <div className="overview-drawer-actions">
          <button
            type="button"
            className="overview-btn-primary"
            onClick={() => onOpenReader(true, currentSlideNumber)}
          >
            <Presentation size={17} aria-hidden="true" />
            <span>Present overview</span>
          </button>

          <button
            type="button"
            className="overview-btn-secondary"
            onClick={() => onOpenReader(false, currentSlideNumber)}
          >
            <BookOpen size={16} aria-hidden="true" />
            <span>Open in PDF reader</span>
          </button>

          <div className="overview-drawer-downloads">
            <a href={item.pdf} download className="overview-btn-ghost">
              <ArrowDownToLine size={15} aria-hidden="true" />
              <span>Overview PDF</span>
            </a>
            {item.pptx && (
              <a href={item.pptx} download className="overview-btn-ghost">
                <ArrowDownToLine size={15} aria-hidden="true" />
                <span>Overview PPTX</span>
              </a>
            )}
          </div>
        </div>

        <div className="overview-drawer-companions">
          <SynopsisButton book={item.sourceBook} showLabel />
          {audio && (
            <button
              type="button"
              className="overview-companion-btn"
              onClick={onOpenAudio}
              aria-label={`${audioActionLabel(audio)} for ${item.sourceBook.title}`}
            >
              {explainer ? <PlayCircle size={15} aria-hidden="true" /> : <Headphones size={15} aria-hidden="true" />}
              <span>{audioBadgeLabel(audio)}</span>
            </button>
          )}
          {item.kind === 'overview' && (
            <Link className="overview-companion-link" to={`/library/?book=${encodeURIComponent(item.sourceBookId)}`}>
              <BookOpen size={14} aria-hidden="true" />
              <span>{item.canReadSourceEbook ? 'Read source E-Book' : 'Open source text'}</span>
            </Link>
          )}
        </div>

        {onAskLibrarian && (
          <div className="overview-drawer-ask">
            <AskAboutRecord onClick={onAskLibrarian} />
          </div>
        )}

        <p className="overview-drawer-note">
          {item.imageOnly
            ? 'Image-based widescreen slides. Use arrow keys on Stage to preview chapters or open the source edition for selectable text.'
            : 'Curated widescreen slide deck from the Acuity Open Library.'}
        </p>
      </aside>
    </>
  );
}
