import { Readable } from 'node:stream';
import { clientIp, HUMAN_CHECK_FAILED, verifyTurnstile } from '../turnstile/verify.mjs';
import { createRateLimiter, isAllowedOrigin, requestClientKey, sendJson, setCorsHeaders } from './api.mjs';

const AGENT_ID_RE = /^[a-zA-Z0-9_-]{1,120}$/;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_MESSAGE_CHARS = 2000;

const checkSessionRate = createRateLimiter({ maxPerWindow: 20, windowMs: 10 * 60_000 });
const checkMessageRate = createRateLimiter({ maxPerWindow: 60, windowMs: 60_000 });

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else reject(Object.assign(new Error('Message is too long.'), { status: 413 }));
    });
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON payload.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function sanitizeContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const pick = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
  const ctx = {
    route: pick(raw.route, 60),
    url: pick(raw.url, 400),
    view: pick(raw.view, 40),
    timelineMode: pick(raw.timelineMode, 30),
    period: pick(raw.period, 100),
    collection: pick(raw.collection, 100),
    format: pick(raw.format, 30),
    searchQuery: pick(raw.searchQuery, 200),
  };
  if (raw.record && typeof raw.record === 'object' && !Array.isArray(raw.record)) {
    ctx.record = {
      id: pick(raw.record.id, 160),
      title: pick(raw.record.title, 240),
      author: pick(raw.record.author, 160),
      translator: pick(raw.record.translator, 160),
      period: pick(raw.record.period, 100),
      collection: pick(raw.record.collection, 100),
      shortDescription: pick(raw.record.shortDescription, 400),
    };
  }
  return ctx;
}

function agentBaseUrl() {
  return (process.env.LIBRARIAN_AGENT_URL || '').trim().replace(/\/+$/, '');
}

function agentHeaders(extra = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra };
  const secret = (process.env.LIBRARIAN_AGENT_SECRET || '').trim();
  if (secret) headers['X-Acuity-Librarian-Secret'] = secret;
  return headers;
}

export async function handleChatProxy(req, res, pathname, lookupForChat) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }
  if (!isAllowedOrigin(req)) {
    sendJson(res, 403, { error: 'Origin not allowed' }, { cacheControl: 'no-store' });
    return;
  }

  const base = agentBaseUrl();
  if (!base) {
    sendJson(res, 503, { error: 'Digital Librarian chat agent is not configured yet.' }, { cacheControl: 'no-store' });
    return;
  }

  const client = requestClientKey(req);

  const post = /^\/api\/librarian\/chat\/session(?:\/([^/]+))?$/.exec(pathname);
  if (post && req.method === 'POST') {
    const sessionId = post[1];
    if (sessionId && !AGENT_ID_RE.test(sessionId)) {
      sendJson(res, 400, { error: 'Invalid session ID.' }, { cacheControl: 'no-store' });
      return;
    }
    if (!(sessionId ? checkMessageRate(client) : checkSessionRate(client))) {
      const error = sessionId ? 'Too many messages. Please slow down slightly.' : 'Too many chat sessions started. Please wait a moment.';
      sendJson(res, 429, { error }, { cacheControl: 'no-store' });
      return;
    }
    let body;
    try { body = await readJson(req); }
    catch (err) {
      sendJson(res, err.status || 400, { error: err.message }, { cacheControl: 'no-store' });
      return;
    }
    const skipTurnstileDev = process.env.NODE_ENV !== 'production' && process.env.LIBRARIAN_ALLOW_LOCAL_DEV === '1';
    if (!sessionId && !skipTurnstileDev && body?.turnstile !== undefined) {
      const ok = await verifyTurnstile(body.turnstile, 'librarian_chat', clientIp(req));
      if (!ok) {
        sendJson(res, 403, { error: HUMAN_CHECK_FAILED }, { cacheControl: 'no-store' });
        return;
      }
    }
    const message = typeof body?.message === 'string' ? body.message.trim().slice(0, MAX_MESSAGE_CHARS) : '';
    if (!message) {
      sendJson(res, 400, { error: 'Message is required.' }, { cacheControl: 'no-store' });
      return;
    }
    const context = sanitizeContext(body?.context) ?? {};
    // Never accept catalogue evidence from the browser. The proxy has the index
    // locally, so an open record needs no round trip back from the agent.
    let records = [];
    if (lookupForChat && (context.record?.id || !sessionId)) {
      try {
        records = lookupForChat(message, context.record?.id);
      } catch {
        console.warn('[librarian] Local catalogue lookup unavailable');
      }
    }
    if (records.length) {
      context.catalogue = records.map(record => ({
        id: record.id, title: record.title, author: record.author, translator: record.translator,
        collection: record.collection, period: record.period, kind: record.kind, formats: record.formats,
        audio: record.audioMediaType, synopsis: Boolean(record.ttsUrl), overviews: record.overviewIds?.length,
        pageUrl: record.pageUrl, description: (record.description || record.shortDescription || '').slice(0, 600),
      }));
    }
    const endpoint = sessionId ? '/eve/v1/session/' + encodeURIComponent(sessionId) : '/eve/v1/session';
    try {
      const upstream = await fetch(base + endpoint, {
        method: 'POST',
        headers: agentHeaders(),
        body: JSON.stringify({ message, clientContext: { libraryContext: context } }),
        signal: AbortSignal.timeout(15_000),
      });
      const payload = await upstream.json();
      if (upstream.ok && records.length) {
        payload.catalogueCards = records.map(({ id, title, author, translator, period, ttsUrl, hasAudio }) =>
          ({ id, title, author, translator, period, ttsUrl, hasAudio }));
      }
      sendJson(res, upstream.status, payload, { cacheControl: 'no-store' });
    } catch {
      sendJson(res, 502, { error: 'Unable to reach the Librarian service.' }, { cacheControl: 'no-store' });
    }
    return;
  }

  // GET /api/librarian/chat/session/:id/stream — NDJSON event stream
  const streamMatch = /^\/api\/librarian\/chat\/session\/([^/]+)\/stream$/.exec(pathname);
  if (streamMatch && req.method === 'GET') {
    const sessionId = streamMatch[1];
    if (!AGENT_ID_RE.test(sessionId)) {
      sendJson(res, 400, { error: 'Invalid session ID.' }, { cacheControl: 'no-store' });
      return;
    }
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const started = Date.now();
    try {
      // Follow-up turns resume from the client's cursor so earlier turns are not replayed.
      const startIndex = new URL(req.url || '/', 'http://localhost').searchParams.get('startIndex');
      const cursor = startIndex !== null && /^\d{1,9}$/.test(startIndex) ? `?startIndex=${startIndex}` : '';
      const upstream = await fetch(`${base}/eve/v1/session/${encodeURIComponent(sessionId)}/stream${cursor}`, {
        method: 'GET',
        headers: agentHeaders({ Accept: 'application/x-ndjson' }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(100_000)]),
      });
      if (!upstream.ok || !upstream.body) {
        sendJson(res, upstream.status || 502, { error: 'Stream unavailable.' }, { cacheControl: 'no-store' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      });
      res.flushHeaders?.();
      const stream = Readable.fromWeb(upstream.body);
      let firstByteMs;
      stream.once('data', () => { firstByteMs = Date.now() - started; });
      res.once('close', () => {
        const elapsedMs = Date.now() - started;
        if (elapsedMs > 10_000) console.info('[librarian] Slow stream', { elapsedMs, firstByteMs, resumed: Boolean(cursor) });
      });
      stream.on('error', () => { if (!res.destroyed) res.end(); });
      stream.pipe(res);
    } catch {
      if (!res.headersSent) sendJson(res, 502, { error: 'Stream interrupted.' }, { cacheControl: 'no-store' });
      else if (!res.destroyed) res.end();
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' }, { cacheControl: 'no-store' });
}
