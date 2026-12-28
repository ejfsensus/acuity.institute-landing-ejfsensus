import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';

const out = 'node_modules/.cache/librarian-widget-test.mjs';
let Widget, Provider, useLibrarian, createRoot;
const find = selector => document.querySelector(selector);
const click = selector => act(async () => find(selector).click());
const record = { id: 'tao-te-ching-legge', title: 'Tao Te Ching', author: 'Laozi' };

before(async () => {
  const { window } = new JSDOM('<body><div id="root"></div></body>', { url: 'https://acuity.institute/library/' });
  Object.assign(globalThis, {
    window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} disconnect() {} },
  });
  Object.assign(window.HTMLDialogElement.prototype, {
    show() { this.open = true; },
    showModal() { this.open = true; this.modal = true; },
    close() { this.open = false; this.modal = false; },
  });
  await build({
    stdin: {
      contents: `export {default as Widget} from './LibrarianWidget';
        export {LibrarianProvider as Provider, useLibrarian} from './LibrarianContext';`,
      resolveDir: 'src/components/librarian',
    },
    outfile: out, bundle: true, packages: 'external', platform: 'node', format: 'esm', jsx: 'automatic',
    loader: { '.css': 'empty' },
  });
  ({ createRoot } = await import('react-dom/client'));
  ({ Widget, Provider, useLibrarian } = await import(new URL('../' + out, import.meta.url)));
});

async function mount(t, openRecord = true) {
  let store;
  function App() {
    store = useLibrarian();
    return createElement(Widget);
  }
  const root = createRoot(find('#root'));
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(createElement(Provider, null, createElement(App))));
  if (openRecord) await act(async () => store.openWidget({ record }));
  return root;
}

test('a previous dismissal cannot hide the launcher on load or after closing the panel', async t => {
  const key = 'acuity.librarian.dismissed.v1';
  window.localStorage.setItem(key, '1');
  t.after(() => window.localStorage.removeItem(key));
  await mount(t, false);
  await click('.librarian-launcher-main');
  await click('[aria-label="Expand Librarian"]');
  const panel = find('dialog');
  // The compact panel's close event can arrive after showModal().
  await act(async () => panel.dispatchEvent(new window.Event('close')));
  assert.equal(find('dialog')?.modal, true);
  await click('[aria-label="Close Librarian"]');
  assert.ok(find('.librarian-launcher-main'));
  await click('.librarian-launcher-main');
  assert.ok(find('dialog')?.open);
});

test('a native dialog close restores the launcher and keeps the record context', async t => {
  await mount(t);
  await act(async () => {
    const panel = find('dialog');
    panel.close();
    panel.dispatchEvent(new window.Event('close'));
  });
  await click('.librarian-launcher-main');
  assert.equal(find('.librarian-welcome h3').textContent, record.title);
});

test('record prompt expands, streams safe Markdown without moving the reader, then appends cards', async t => {
  let stream;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, body: init.body && JSON.parse(init.body) });
    if (init.method === 'POST') return Response.json({ sessionId: 'session_1' });
    return new Response(new ReadableStream({ start(controller) { stream = controller; } }));
  });
  const line = event => act(async () => stream.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n')));
  await mount(t);
  assert.equal(find('dialog').modal, true);
  assert.equal(find('.librarian-welcome h3').textContent, record.title);
  assert.equal(document.activeElement, find('textarea'));
  assert.equal(requests.length, 0);
  await click('.librarian-starter');
  assert.equal(requests[0].body.context.record.id, record.id);
  assert.match(find('.librarian-body .librarian-thinking').textContent, /Thinking/);
  await line({ facts: [{ type: 'call.settled', data: { output: record } }] });
  assert.equal(find('.librarian-card'), null);
  const feed = find('.librarian-body');
  feed.scrollTop = 52;
  const delta = '## Editions\n\n**The Tao**\n\n- [Read](/library/)\n- [Bad](javascript:alert)\n\n<img src=x> ![remote](https://example.com/a)';
  await line({ progress: { type: 'content.delta', data: { kind: 'text', delta } } });
  assert.equal(find('.librarian-markdown strong').textContent, 'The Tao');
  assert.match(find('.librarian-thinking').textContent, /Writing/);
  assert.equal(find('.librarian-markdown li a').getAttribute('href'), '/library/');
  assert.equal(find('.librarian-markdown img, a[href^="javascript:"]'), null);
  assert.equal(find('.librarian-card'), null);
  // A long turn can span multiple Eve stream leases.
  await act(async () => stream.close());
  assert.match(requests[2].url, /startIndex=2$/);
  await line({ facts: [{ type: 'turn.settled', data: { outcome: 'completed' } }] });
  assert.equal(feed.scrollTop, 52);
  assert.equal(find('.librarian-thinking'), null);
  assert.equal(find('.librarian-card-title').textContent, record.title);
  assert.equal(find('.librarian-cards').previousElementSibling, find('.librarian-markdown'));
  await click('[aria-label="Return to compact chat"]');
  assert.equal(find('dialog').modal, false);
  assert.equal(find('.librarian-body'), feed);
});

test('a heartbeat-only stream times out and the original record question can be retried', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const posts = [];
  let stream;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init.method === 'POST') {
      posts.push(JSON.parse(init.body));
      return Response.json({ sessionId: 'session_' + posts.length, catalogueCards: [record] });
    }
    return new Response(new ReadableStream({ start(controller) {
      stream = controller;
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason));
    } }));
  });
  await mount(t);
  await click('.librarian-starter');
  await act(async () => {
    t.mock.timers.tick(25_000);
    stream.enqueue(new TextEncoder().encode('{"$eve":"heartbeat"}\n'));
  });
  await act(async () => t.mock.timers.tick(5_001));
  assert.equal(find('.librarian-thinking'), null);
  assert.match(find('.librarian-retry').textContent, /timed out/);
  await click('.librarian-retry button');
  assert.deepEqual(posts[1], posts[0]);
  assert.equal(document.querySelectorAll('.librarian-turn').length, 1);
  assert.equal(find('.librarian-card'), null);
  await act(async () => stream.enqueue(new TextEncoder().encode(JSON.stringify({ facts: [
    { type: 'content.completed', data: { kind: 'text', phase: 'reply', value: '[Tao](/library/tao-te-ching-legge/)' } },
    { type: 'turn.settled', data: { outcome: 'completed' } },
  ] }) + '\n')));
  assert.equal(find('.librarian-card-title').textContent, record.title);
  assert.equal(find('.librarian-retry'), null);
});

const firstGreeting = 'Welcome to the Library! Do you have a question, or shall I give you examples of what you can ask?';
const repeatGreeting = 'How can I assist you with the Library?';

function voiceMocks(t, models) {
  window.localStorage.clear();
  const grants = [];
  const sockets = [];
  const tracks = [];
  const contexts = [];
  const constraints = [];
  let checks = 0;
  window.turnstile = {
    render(_, options) {
      assert.equal(options.action, 'librarian_voice');
      const token = 'check-' + ++checks;
      options.callback(token);
      return token;
    },
    remove() {},
    reset() { assert.fail('must not reset an active call'); },
  };
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    async getUserMedia(options) {
      constraints.push(options);
      const track = Object.assign(new EventTarget(), { stop() { this.stopped = true; } });
      tracks.push(track);
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
  } });
  globalThis.AudioContext = class {
    constructor() { contexts.push(this); }
    currentTime = 0;
    sampleRate = 48000;
    baseLatency = 0.01;
    outputLatency = 0.07;
    createBuffer(_, length, rate) {
      return { duration: length / rate, getChannelData: () => new Float32Array(length) };
    }
    createBufferSource() { return { connect() {}, start() {}, stop() {} }; }
    async resume() {}
    async close() {}
    createMediaStreamSource() { return { connect() {} }; }
    createScriptProcessor(size) {
      this.processor = { size, connect() {}, disconnect() {} };
      return this.processor;
    }
    capture(time) {
      this.currentTime = time;
      const samples = new Float32Array(this.processor.size).fill(0.5);
      const inputBuffer = { duration: samples.length / this.sampleRate, getChannelData: () => samples };
      return act(async () => this.processor.onaudioprocess({ inputBuffer }));
    }
  };
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor() { sockets.push(this); }
    frames = [];
    send(message) {
      if (message instanceof ArrayBuffer) this.frames.push(message);
      else this.sent.push(JSON.parse(message));
    }
    play(seconds) {
      const data = new Int16Array(24000 * seconds).fill(16000).buffer;
      return act(async () => this.onmessage({ data }));
    }
    close() { this.readyState = 3; }
    receive(message) { return act(async () => this.onmessage({ data: JSON.stringify(message) })); }
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.startsWith('/api/librarian/search?')) return Response.json({ records: [record] });
    assert.equal(url, '/api/librarian/voice-token');
    grants.push(JSON.parse(init.body).turnstile);
    return Response.json({ accessToken: 'test-grant', models });
  });
  return { grants, sockets, tracks, contexts, constraints, checkCount: () => checks };
}

test('voice survives state transitions and only spends a fresh challenge on deliberate retry', async t => {
  const { grants, sockets, tracks, checkCount } = voiceMocks(t);
  await mount(t);
  await click('.librarian-mode-btn');
  await click('.librarian-voice-start');
  const [ws] = sockets;
  ws.onopen();
  const { agent } = ws.sent[0];
  assert.deepEqual(agent.listen.provider, { type: 'deepgram', model: 'nova-3' });
  assert.deepEqual(agent.speak.provider, { type: 'deepgram', version: 'v2', model: 'flux-dennis-en', speed: 1.2, expressivity: 1 });
  assert.deepEqual(agent.think.provider, { type: 'google', model: 'gemini-3.8-flash' });
  assert.equal(agent.greeting, firstGreeting);
  assert.match(agent.think.prompt, /say each title aloud first/);
  assert.match(agent.think.prompt, /readAloud: Tao Te Ching by Laozi/);
  await ws.receive({ type: 'Welcome' });
  assert.match(find('.librarian-voice-status').textContent, /Connecting/);
  await ws.receive({ type: 'SettingsApplied' });
  assert.equal(find('.librarian-voice-status').textContent, 'Listening');
  await ws.receive({ type: 'AgentThinking' });
  await ws.receive({ type: 'FunctionCallRequest', functions: [
    { id: 'fn1', name: 'search_library', arguments: '{"query":"Tao"}', client_side: true },
  ] });
  assert.equal(ws.sent[1].type, 'FunctionCallResponse');
  assert.equal(JSON.parse(ws.sent[1].content).records[0].id, record.id);
  assert.equal(find('.librarian-card'), null);
  await ws.receive({ type: 'AgentStartedSpeaking' });
  await ws.receive({ type: 'ConversationText', role: 'assistant', content: 'Here is an edition.' });
  await ws.receive({ type: 'AgentAudioDone' });
  assert.ok(find('.librarian-card'));
  assert.equal(ws.readyState, 1);
  assert.equal(checkCount(), 1);
  assert.ok(!tracks[0].stopped);
  await click('.librarian-voice-end');
  assert.ok(tracks[0].stopped);
  assert.equal(ws.readyState, 3);
  assert.equal(checkCount(), 1);
  await click('.librarian-voice-start');
  await click('.librarian-voice-start');
  assert.deepEqual(grants, ['check-1', 'check-2']);
  sockets[1].onopen();
  assert.equal(sockets[1].sent[0].agent.greeting, repeatGreeting);
  await act(async () => ws.onclose({ code: 1000 }));
  assert.equal(sockets[1].readyState, 1);
  await act(async () => sockets[1].onclose({ code: 1006 }));
  assert.ok(tracks[1].stopped);
  assert.match(find('.librarian-msg.is-system').textContent, /1006/);
});

test('mobile calls suppress speaker feedback through queued audio and resume without changing manual mute', async t => {
  t.mock.getter(Object.getPrototypeOf(navigator), 'userAgent', () => 'Mozilla/5.0 (iPhone) Mobile');
  const { sockets, contexts, constraints } = voiceMocks(t);
  await mount(t);
  await click('.librarian-mode-btn');
  await click('.librarian-voice-start');
  const [ws] = sockets;
  const [audio] = contexts;
  const status = () => find('.librarian-voice-status').textContent;
  ws.onopen();
  await ws.receive({ type: 'SettingsApplied' });
  assert.equal(constraints[0].audio.echoCancellation, true);
  assert.equal(constraints[0].audio.noiseSuppression, true);
  await audio.capture(0);
  assert.equal(ws.frames.length, 1);

  // Greetings can arrive without AgentStartedSpeaking. The second chunk is
  // queued after the first even though the server has already finished.
  await ws.play(1);
  await ws.play(1);
  await ws.receive({ type: 'AgentAudioDone' });
  await audio.capture(0.5);
  await audio.capture(1.8);
  await audio.capture(2.12);
  await audio.capture(2.30); // this block still overlaps the echo tail
  assert.equal(ws.frames.length, 1);
  assert.match(status(), /Mic paused/);
  await audio.capture(2.4);
  assert.equal(ws.frames.length, 2);
  assert.equal(status(), 'Listening');

  await ws.receive({ type: 'AgentStartedSpeaking' });
  await ws.play(1);
  await click('.librarian-voice-mute');
  await ws.receive({ type: 'AgentAudioDone' });
  await audio.capture(4);
  assert.equal(ws.frames.length, 2);
  assert.equal(status(), 'Microphone muted');
  await click('.librarian-voice-mute');
  await audio.capture(4.1);
  assert.equal(ws.frames.length, 3);

  await ws.play(5);
  await click('.librarian-voice-end');
  assert.equal(status(), 'Call ended');
  await click('.librarian-voice-start');
  await click('.librarian-voice-start');
  sockets[1].onopen();
  await sockets[1].receive({ type: 'SettingsApplied' });
  await contexts[1].capture(0);
  assert.equal(sockets[1].frames.length, 1);
});

test('desktop callers can still interrupt while the Librarian is speaking', async t => {
  const { sockets, contexts } = voiceMocks(t);
  await mount(t);
  await click('.librarian-mode-btn');
  await click('.librarian-voice-start');
  const [ws] = sockets;
  ws.onopen();
  await ws.receive({ type: 'SettingsApplied' });
  await ws.receive({ type: 'AgentStartedSpeaking' });
  await ws.play(2);
  await contexts[0].capture(0.5);
  assert.equal(ws.frames.length, 1);
  assert.ok(new Int16Array(ws.frames[0]).some(sample => sample !== 0));
  await ws.receive({ type: 'UserStartedSpeaking' });
  assert.equal(find('.librarian-voice-status').textContent, 'Listening');
});

test('voice tools give each choice a spoken title and keep the original title on cards', async t => {
  const { sockets } = voiceMocks(t);
  await mount(t);
  await click('.librarian-mode-btn');
  await click('.librarian-voice-start');
  const [ws] = sockets;
  ws.onopen();
  await ws.receive({ type: 'SettingsApplied' });

  const original = { id: 'original', title: '道德經', author: 'Traditional · Taoist' };
  const edition = { id: 'edition', title: 'The "art" of rhetoric', author: 'Aristotle' };
  const passage = { title: 'The Diamond Sutra', author: null, text: 'Exact excerpt.' };
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.startsWith('/api/librarian/search?')) return Response.json({
      records: [record, original, { id: 'broken', title: ' ', author: 'Unknown' }, edition],
    });
    if (url.startsWith('/api/librarian/era?')) return Response.json({
      period: 'classical', records: [{ id: 'analects', title: '論語', author: 'Traditional · Confucian' }],
    });
    if (url.startsWith('/api/librarian/record/')) return Response.json({
      id: 'poem', title: 'The Song Celestial', author: 'Edwin Arnold (trans)',
    });
    if (url.startsWith('/api/librarian/passages?')) return Response.json({ passages: [passage] });
    assert.fail(url);
  });

  async function tool(name, args) {
    await ws.receive({ type: 'FunctionCallRequest', functions: [
      { id: name, name, arguments: JSON.stringify(args), client_side: true },
    ] });
    const response = ws.sent.at(-1);
    assert.equal(response.id, name);
    return JSON.parse(response.content);
  }
  const search = await tool('search_library', { query: 'philosophy' });
  assert.equal(search.returned, 3);
  assert.deepEqual(search.records.map(r => r.readAloud), [
    'Tao Te Ching by Laozi', 'Tao Te Ching', 'The art of rhetoric by Aristotle',
  ]);
  await ws.receive({ type: 'ConversationText', role: 'assistant', content: search.records[0].readAloud });
  assert.deepEqual(Array.from(document.querySelectorAll('.librarian-card-title'), el => el.textContent),
    [record.title, original.title, edition.title]);
  const era = await tool('browse_era', { period: 'classical' });
  assert.equal(era.records[0].readAloud, 'The Analects');
  const details = await tool('get_record_details', { record_id: 'poem' });
  assert.equal(details.readAloud, 'The Song Celestial, translated by Edwin Arnold');
  const results = await tool('search_passages', { query: 'excerpt' });
  assert.deepEqual(results.passages[0], { ...passage, readAloud: passage.title });
});

test('voice follows new turns, preserves reading position through fragments and keeps cards with their reply', async t => {
  const { sockets } = voiceMocks(t);
  await mount(t);
  await click('.librarian-mode-btn');
  await click('.librarian-voice-start');
  const [ws] = sockets;
  ws.onopen();
  await ws.receive({ type: 'SettingsApplied' });
  const feed = find('.librarian-voice-transcript');
  const say = (role, content) => ws.receive({ type: 'ConversationText', role, content });
  // Supply layout metrics for the scroll code in jsdom.
  t.mock.getter(window.HTMLElement.prototype, 'offsetTop', function () {
    if (this.parentElement === feed) return Array.from(feed.children).indexOf(this) * 300;
    const longQuestion = this.previousElementSibling?.textContent.length > 100;
    return this.parentElement?.offsetTop + (longQuestion ? 400 : 60);
  });
  Object.defineProperty(feed, 'clientHeight', { value: 250 });
  await say('assistant', 'Welcome!');
  await ws.receive({ type: 'AgentAudioDone' });
  await ws.receive({ type: 'UserStartedSpeaking' });
  await say('user', 'Which edition?');
  assert.equal(feed.scrollTop, 300);
  await ws.receive({ type: 'FunctionCallRequest', functions: [
    { id: 'fn1', name: 'search_library', arguments: '{"query":"Tao"}', client_side: true },
  ] });
  await say('assistant', 'Try this translation.');
  const answer = feed.lastElementChild.querySelector('.is-assistant');
  assert.equal(feed.scrollTop, 300);
  feed.scrollTop = 370;
  await say('assistant', 'It has notes.');
  await ws.receive({ type: 'AgentAudioDone' });
  assert.equal(answer.textContent, 'Try this translation. It has notes.');
  assert.equal(feed.scrollTop, 370);
  assert.equal(answer.nextElementSibling.querySelector('.librarian-card-title').textContent, record.title);

  feed.scrollTop = 80;
  await act(async () => feed.dispatchEvent(new window.Event('scroll')));
  await ws.receive({ type: 'UserStartedSpeaking' });
  await say('user', 'Who translated it?');
  await say('assistant', 'James Legge.');
  assert.equal(feed.scrollTop, 80);
  assert.equal(feed.lastElementChild.querySelector('.librarian-card'), null);
  await click('[aria-label="Back to live transcript"]');
  assert.equal(feed.scrollTop, 600);
  await ws.receive({ type: 'UserStartedSpeaking' });
  await say('user', 'Tell me more. '.repeat(30));
  assert.equal(feed.scrollTop, 900);
  await say('assistant', 'Of course.');
  assert.equal(feed.scrollTop, 1300);
});

test('cancelling a pending microphone prompt stops a late stream without requesting a token', async t => {
  const { grants, sockets, tracks } = voiceMocks(t);
  const media = navigator.mediaDevices;
  const original = media.getUserMedia;
  let allow;
  media.getUserMedia = () => new Promise(resolve => { allow = () => resolve(original()); });
  await mount(t);
  await click('.librarian-mode-btn');
  await click('.librarian-voice-start');
  await click('.librarian-voice-end');
  await act(async () => allow());
  assert.ok(tracks[0].stopped);
  assert.equal(grants.length, 0);
  assert.equal(sockets.length, 0);
});

test('the welcome survives failed setup and a new widget remembers a connected call', async t => {
  const { sockets } = voiceMocks(t, { tts: 'aura-2-thalia-en', llm: 'gpt-4.1-mini' });
  const root = await mount(t);
  await click('.librarian-mode-btn');
  await click('.librarian-voice-start');
  sockets[0].onopen();
  const { agent } = sockets[0].sent[0];
  assert.equal(agent.greeting, firstGreeting);
  assert.deepEqual(agent.speak.provider, { type: 'deepgram', version: 'v1', model: 'aura-2-thalia-en', speed: 1.2 });
  assert.deepEqual(agent.think.provider, { type: 'open_ai', model: 'gpt-4.1-mini' });
  assert.equal(agent.listen.provider.model, 'nova-3');
  await sockets[0].receive({ type: 'Welcome' });
  await sockets[0].receive({ type: 'Error', description: 'Settings rejected' });
  await click('.librarian-voice-start');
  await click('.librarian-voice-start');
  sockets[1].onopen();
  assert.equal(sockets[1].sent[0].agent.greeting, firstGreeting);
  await sockets[1].receive({ type: 'SettingsApplied' });
  await act(async () => root.unmount());
  await mount(t);
  await click('.librarian-mode-btn');
  await click('.librarian-voice-start');
  sockets[2].onopen();
  assert.equal(sockets[2].sent[0].agent.greeting, repeatGreeting);
});
