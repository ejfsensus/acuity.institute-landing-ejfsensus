import './libraryShare';
import { subscribeSynopsis, synopsisLabels, synopsisStatus, toggleSynopsis } from './synopsisPlayer';

const button = document.querySelector<HTMLButtonElement>('[data-synopsis]');
const url = button?.dataset.synopsis;
if (button && url) {
  subscribeSynopsis(url, () => {
    button.textContent = synopsisLabels[synopsisStatus(url)];
  });
  button.addEventListener('click', () => toggleSynopsis(url));
  button.hidden = false;
}
