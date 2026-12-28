/** Lightweight launcher for pre-rendered Library records and hubs. */
import './librarian.css';

const recordLink = document.querySelector<HTMLAnchorElement>('a[data-librarian-ask]');
const pill = document.createElement('div');
pill.className = 'librarian-launcher';
pill.setAttribute('role', 'region');
pill.setAttribute('aria-label', 'Digital Librarian');

const link = document.createElement('a');
link.className = 'librarian-launcher-main';
link.href = recordLink?.href ?? '/library/?librarian=open';
link.innerHTML = '<span class="librarian-launcher-glyph" aria-hidden="true">✧</span><span>Ask the Librarian</span>';
pill.append(link);
document.body.append(pill);
