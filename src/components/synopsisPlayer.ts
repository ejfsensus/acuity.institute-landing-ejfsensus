// One on-demand player for all representations of a record, including its dialog.
type Status = 'idle' | 'playing' | 'paused' | 'error';
let current: { url: string; audio: HTMLAudioElement; status: Status } | undefined;
const listeners = new Map<string, Set<() => void>>();

export function synopsisStatus(url: string): Status {
  return current?.url === url ? current.status : 'idle';
}

function notify(url: string) {
  listeners.get(url)?.forEach(listener => listener());
}

export function stopSynopsis() {
  if (!current) return;
  const { audio, url } = current;
  current = undefined;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  notify(url);
}

export function subscribeSynopsis(url: string, listener: () => void) {
  const group = listeners.get(url) ?? new Set();
  group.add(listener);
  listeners.set(url, group);
  return () => {
    group.delete(listener);
    if (group.size) return;
    listeners.delete(url);
    if (current?.url === url) stopSynopsis();
  };
}

export function toggleSynopsis(url: string) {
  if (current?.url !== url || current.status === 'error') {
    stopSynopsis();
    const audio = new Audio(url);
    current = { url, audio, status: 'idle' };
    audio.onended = () => { if (current?.audio === audio) stopSynopsis(); };
    audio.onpause = () => {
      if (current?.audio === audio && audio.paused && current.status === 'playing') {
        current.status = 'paused';
        notify(url);
      }
    };
    audio.onerror = () => {
      if (current?.audio !== audio) return;
      current.status = 'error';
      notify(url);
    };
  }
  const player = current;
  if (player.status === 'playing') {
    player.status = 'paused';
    player.audio.pause();
  } else {
    player.status = 'playing';
    void player.audio.play().catch(error => {
      if (current !== player || player.status !== 'playing' || error.name === 'AbortError') return;
      player.status = 'error';
      notify(url);
    });
  }
  notify(url);
}

export const synopsisLabels = {
  idle: 'Listen to article synopsis',
  playing: 'Pause synopsis',
  paused: 'Resume synopsis',
  error: 'Audio unavailable. Retry synopsis',
};
