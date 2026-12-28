import { MessageCircleMore } from 'lucide-react';
import './librarian.css';

export function AskAboutRecord({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="librarian-record-ask" aria-haspopup="dialog" onClick={onClick}>
      <MessageCircleMore aria-hidden="true" />
      <span>
        <strong>Ask about this record</strong>
        <small>Chat with the Librarian by text or voice.</small>
      </span>
    </button>
  );
}
