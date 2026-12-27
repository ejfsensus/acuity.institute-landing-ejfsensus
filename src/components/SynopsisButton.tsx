import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { Pause, RotateCcw, Volume2 } from 'lucide-react';
import { isSynopsisUrl } from '../data/libraryAudio';
import type { LibraryBook } from '../data/library';
import { stopSynopsis, subscribeSynopsis, synopsisLabels, synopsisStatus, toggleSynopsis } from './synopsisPlayer';
import './synopsis.css';

type Props = { book: Pick<LibraryBook, 'title' | 'ttsUrl'>; showLabel?: boolean; canPlay?: () => boolean };

export default function SynopsisButton({ book, showLabel, canPlay }: Props) {
  const url = isSynopsisUrl(book.ttsUrl) ? book.ttsUrl : undefined;
  const subscribe = useCallback((listener: () => void) =>
    url ? subscribeSynopsis(url, listener) : () => {}, [url]);
  const status = useSyncExternalStore(subscribe, () => url ? synopsisStatus(url) : 'idle', () => 'idle' as const);
  useEffect(() => {
    if (!showLabel) return;
    if (!url || synopsisStatus(url) === 'idle') stopSynopsis();
    return stopSynopsis;
  }, [url, showLabel]);
  if (!url) return null;
  const label = synopsisLabels[status];
  const Icon = status === 'playing' ? Pause : status === 'error' ? RotateCcw : Volume2;
  return <button type="button" className={showLabel ? 'synopsis-action' : 'synopsis-icon'}
    aria-label={showLabel ? label : label + ' for ' + book.title} title={label}
    data-status={status} onClick={() => { if (!canPlay || canPlay()) toggleSynopsis(url); }}>
    <Icon size={16} aria-hidden="true" />
    {showLabel && label}
    {status === 'error' && !showLabel && <span role="alert" className="sr-only">{label}</span>}
  </button>;
}
