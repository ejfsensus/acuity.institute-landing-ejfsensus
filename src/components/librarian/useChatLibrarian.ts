import { useCallback, useEffect, useRef, useState } from 'react';
import { applyStreamLine, assistantText, createChatTurnState, extractCardsFromToolOutput } from './chatStream';
import type { LibrarianContext, LibrarianMessage, LibrarianRecordSummary } from './types';

function makeId(prefix: string) {
  return prefix + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
}

const IDLE_TIMEOUT = 30_000;
const TURN_TIMEOUT = 90_000;
const INTERRUPTED = 'The Librarian could not finish this reply.';

export function useChatLibrarian() {
  const [messages, setMessages] = useState<LibrarianMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<{ text: string; context: LibrarianContext } | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  // Cursor into the eve session stream: the next stored line to read. Follow-up turns resume
  // from here so earlier turns are not replayed.
  const streamIndexRef = useRef(0);

  useEffect(() => () => streamAbortRef.current?.abort(), []);

  const readNdjsonStream = useCallback(async (
    sessionId: string, assistantMsgId: string, signal: AbortSignal,
    onProgress: () => void, candidates: LibrarianRecordSummary[],
  ) => {
    const openStream = async (cursor: number) => {
      const query = cursor > 0 ? '?startIndex=' + cursor : '';
      const response = await fetch(
        '/api/librarian/chat/session/' + encodeURIComponent(sessionId) + '/stream' + query,
        { headers: { Accept: 'application/x-ndjson' }, signal },
      );
      if (!response.ok || !response.body) throw new Error('Could not open response stream.');
      return response.body.getReader();
    };
    const turn = createChatTurnState(streamIndexRef.current);

    const patchAssistant = (patch: Partial<LibrarianMessage>) => {
      setMessages(prev => prev.map(m => (m.id === assistantMsgId ? { ...m, ...patch } : m)));
    };

    // Keep tool results in the turn until the explanation is complete. Batch
    // progress within a network chunk so a burst of deltas renders only once.
    let renderedText = '';
    let renderedStatus = '';
    const renderProgress = () => {
      const text = assistantText(turn);
      const status = turn.status ?? (text ? 'Writing the reply…' : 'Thinking…');
      if (text === renderedText && status === renderedStatus) return;
      renderedText = text;
      renderedStatus = status;
      patchAssistant({ text, status });
    };

    // An Eve lease can expire mid-answer. Resume the same turn at its stored
    // line cursor rather than treating a partial reply as a completed message.
    let stalledReads = 0;
    while (!turn.settled) {
      const before = turn.nextIndex;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        reader = await openStream(turn.nextIndex);
        while (!turn.settled) {
          const { value, done } = await reader.read();
          buffer += decoder.decode(value, { stream: !done });
          const lines = buffer.split('\n');
          buffer = done ? '' : lines.pop() ?? '';
          const cursor = turn.nextIndex;
          for (const line of lines) {
            if (applyStreamLine(turn, line)) break;
          }
          // Heartbeats keep the transport alive but say nothing about the answer.
          if (turn.nextIndex > cursor) onProgress();
          if (!turn.settled) renderProgress();
          if (done) break;
        }
      } catch (error) {
        // A dropped connection can be resumed safely without posting the question twice.
        if (signal.aborted || !(error instanceof TypeError)) throw error;
      } finally {
        void reader?.cancel().catch(() => {});
      }
      if (turn.settled) break;
      stalledReads = turn.nextIndex === before ? stalledReads + 1 : 0;
      if (stalledReads > 1) throw new Error(INTERRUPTED);
      renderedStatus = 'Reconnecting…';
      patchAssistant({ status: renderedStatus });
    }

    streamIndexRef.current = turn.nextIndex;
    const text = assistantText(turn);
    if (!text || turn.error || (turn.outcome && turn.outcome !== 'completed')) {
      throw new Error(INTERRUPTED);
    }
    // A local catalogue match can be cited directly, without a second tool call.
    const available = new Map([...candidates, ...turn.cards].map(card => [card.id, card]));
    const cited = new Set<LibrarianRecordSummary>();
    for (const match of text.matchAll(/\/library\/([a-z0-9-]+)\//g)) {
      const card = available.get(match[1]);
      if (card) cited.add(card);
    }
    patchAssistant({ text, status: undefined, cards: cited.size ? [...cited].slice(0, 6) : turn.cards });
  }, []);

  const sendMessage = useCallback(
    async (rawText: string, context: LibrarianContext, retrying = false) => {
      const text = rawText.trim();
      if (!text || streamAbortRef.current) return;
      const controller = new AbortController();
      streamAbortRef.current = controller;
      setRetry(null);
      const timeout = () => controller.abort(new DOMException('The reply timed out.', 'TimeoutError'));
      const deadline = setTimeout(timeout, TURN_TIMEOUT);
      let idle = setTimeout(timeout, IDLE_TIMEOUT);
      const markProgress = () => {
        clearTimeout(idle);
        idle = setTimeout(timeout, IDLE_TIMEOUT);
      };
      setBusy(true);

      const userMsg: LibrarianMessage = { id: makeId('u'), role: 'user', text, recordTitle: context.record?.title, createdAt: Date.now() };
      const assistantMsgId = makeId('a');
      const placeholder: LibrarianMessage = {
        id: assistantMsgId,
        role: 'assistant',
        text: '',
        status: 'Thinking…',
        createdAt: Date.now(),
      };
      setMessages(prev => [...(retrying ? prev.slice(0, -2) : prev), userMsg, placeholder]);

      try {
        const isNew = !sessionIdRef.current;
        const endpoint = isNew
          ? '/api/librarian/chat/session'
          : '/api/librarian/chat/session/' + encodeURIComponent(sessionIdRef.current!);

        const response = await fetch(endpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: text, context }),
        });

        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(
            typeof payload?.error === 'string'
              ? payload.error
              : 'The Librarian chat service is temporarily unavailable.',
          );
        }

        const sid = typeof payload?.sessionId === 'string' ? payload.sessionId : sessionIdRef.current;
        if (!sid) throw new Error('Invalid chat session response.');
        if (sid !== sessionIdRef.current) streamIndexRef.current = 0;
        sessionIdRef.current = sid;

        markProgress();
        await readNdjsonStream(sid, assistantMsgId, controller.signal, markProgress, extractCardsFromToolOutput(payload.catalogueCards));
      } catch (err) {
        if (controller.signal.reason?.name === 'AbortError') return;
        const msg = controller.signal.reason?.name === 'TimeoutError'
          ? 'The reply timed out.'
          : err instanceof Error && !(err instanceof TypeError) ? err.message : INTERRUPTED;
        sessionIdRef.current = null;
        streamIndexRef.current = 0;
        setRetry({ text, context });
        setMessages(prev => prev.map(m => m.id === assistantMsgId
          ? { ...m, status: undefined, error: msg }
          : m));
      } finally {
        clearTimeout(idle);
        clearTimeout(deadline);
        streamAbortRef.current = null;
        setBusy(false);
      }
    },
    [readNdjsonStream],
  );

  return { messages, busy, sendMessage, retry: retry && (() => sendMessage(retry.text, retry.context, true)) };
}
