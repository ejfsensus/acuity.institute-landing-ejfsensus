import { ArrowLeft } from 'lucide-react';

export function ReaderBackButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="reader-back" onClick={onClick} aria-label="Back to Library" autoFocus>
      <ArrowLeft size={18} aria-hidden="true" />
      Library
    </button>
  );
}
