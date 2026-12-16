'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { parseMediaLink } = require('./server');

const source = ['keyframe-editor.js', 'app.js'].map(file => fs.readFileSync(require.resolve(`./${file}`), 'utf8')).join('\n');
const youtube = 'https://youtu.be/abcdefghijk';
const instagram = 'https://www.instagram.com/p/TestPost/';
const key = 'framedrop.preferences.v1';

function application({ saved, dark = false, reducedMotion = false, videoEdits = true, manualFraming = true, keyframeEditor = true, listJobs = async () => [], fetch = async () => { throw new Error('Unexpected request'); } } = {}) {
  const elements = new Map();
  const storage = new Map(saved ? [[key, saved]] : []);
  const links = [];
  const warnings = [];
  const element = name => {
    if (elements.has(name)) return elements.get(name);
    const listeners = new Map();
    const attributes = new Map();
    const value = {
      value: '', hidden: true, disabled: false, checked: false, textContent: '', content: '1.0.0', dataset: {}, style: {}, listeners, attributes,
      classList: { toggle() {} },
      setAttribute(name, value) { attributes.set(name, value); },
      removeAttribute(name) { attributes.delete(name); },
      addEventListener(name, callback) { listeners.set(name, callback); },
      contains(target) { return target === this; },
      focus() { document.activeElement = this; },
      querySelector(tag) { return this.children?.find(child => child.tagName === tag) || null; },
      paused: true,
      pause() { this.paused = true; },
      async play() { this.paused = false; this.plays = (this.plays || 0) + 1; },
      load() {},
      canPlayType() { return 'probably'; },
      replaceChildren(...children) { this.children = children; },
      get childElementCount() { return this.children?.length || 0; },
      append(...children) { this.children = children; },
      prepend(...children) { this.children = [...children, ...(this.children || [])]; },
      remove() { this.removed = true; },
      click() { this.clicks = (this.clicks || 0) + 1; }
    };
    Object.defineProperty(value, 'validity', { get: () => ({ valid: Boolean(value.value) && URL.canParse(value.value) }) });
    elements.set(name, value);
    return value;
  };
  const choices = ['light', 'dark', 'system'].map(theme => {
    const choice = element(`theme-${theme}`);
    choice.dataset.themeChoice = theme;
    return choice;
  });
  const document = {
    documentElement: { dataset: {} }, body: { classList: { toggle() {} } },
    querySelector: element, querySelectorAll: () => choices,
    addEventListener: (name, callback) => element('document').listeners.set(name, callback),
    createElement(tag) { const link = element(`link-${links.length}`); link.tagName = tag; links.push(link); return link; }
  };
  const media = { matches: dark, addEventListener(name, callback) { this.change = callback; } };
  const context = vm.createContext({
    document, URL, AbortController, TextDecoderStream, setTimeout, clearTimeout,
    fetch: (url, options) => url === '/api/download' && options?.method !== 'POST'
      ? Promise.resolve({ ok: true, json: async () => ({ videoEdits, manualFraming, keyframeEditor, jobs: await listJobs() }) }) : fetch(url, options),
    console: { warn: (...args) => warnings.push(args) },
    matchMedia: query => query.includes('reduced-motion') ? { matches: reducedMotion } : media,
    navigator: { clipboard: { readText: async () => youtube } },
    localStorage: { getItem: name => storage.get(name), setItem: (name, value) => storage.set(name, value) }
  });
  vm.runInContext(source, context);
  return {
    context, document, media, storage, links, warnings, element,
    fire: (selector, event = 'click', value = {}) => element(selector).listeners.get(event)(value),
    run: code => vm.runInContext(code, context)
  };
}

test('theme preference persists, follows OS changes only in System mode, and menus dismiss', () => {
  const app = application();
  app.fire('#theme-button');
  assert.equal(app.element('#theme-menu').hidden, false);
  app.fire('theme-dark');
  assert.equal(app.document.documentElement.dataset.theme, 'dark');
  assert.equal(app.element('#theme-menu').hidden, true);
  app.media.matches = false;
  app.media.change();
  assert.equal(app.document.documentElement.dataset.theme, 'dark');
  const restored = application({ saved: app.storage.get(key) });
  assert.equal(restored.document.documentElement.dataset.theme, 'dark');
  app.fire('theme-system');
  app.media.matches = true;
  app.media.change();
  assert.equal(app.document.documentElement.dataset.theme, 'dark');
  app.media.matches = false;
  app.media.change();
  assert.equal(app.document.documentElement.dataset.theme, 'light');
  app.fire('#settings-button');
  app.fire('document', 'keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(app.element('#settings-panel').hidden, true);
  assert.equal(app.document.activeElement, app.element('#settings-button'));
  app.fire('#settings-button');
  app.fire('#theme-button');
  app.fire('theme-light');
  app.fire('document', 'keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(app.document.activeElement, app.element('#settings-button'));
  app.fire('#theme-button');
  app.fire('document', 'click', { target: app.element('outside') });
  assert.equal(app.element('#theme-menu').hidden, true);
});

test('unsupported URLs disable Download and show a useful hint; supported URL shapes match the backend', () => {
  const app = application();
  for (const url of ['', 'not a URL', 'https://example.com/', 'https://youtube.com/watch?v=short',
    'https://instagram.com/creator/', 'https://instagram.com/stories/creator/123/', 'http://youtu.be/abcdefghijk',
    youtube, instagram, 'https://youtube.com/shorts/abcdefghijk', 'https://music.youtube.com/watch?v=abcdefghijk',
    'https://www.instagram.com/share/reel/Abc_12/', 'https://instagram.com/creator/reels/Video-1/']) {
    assert.equal(app.context.isSupportedMediaUrl(url), Boolean(parseMediaLink(url)), url);
    app.element('#url').value = url;
    app.context.updateInputState();
    assert.equal(app.element('#submit').disabled, !parseMediaLink(url), url);
    assert.equal(app.element('#url-hint').hidden, !url || Boolean(parseMediaLink(url)), url);
  }
});

test('YouTube preview embeds supported video links and clears the player for other links', () => {
  const app = application();
  for (const url of [youtube, 'https://www.youtube.com/watch?v=abcdefghijk',
    'https://youtube.com/shorts/abcdefghijk', 'https://music.youtube.com/watch?v=abcdefghijk']) {
    app.context.setYoutubeEmbed(url);
    const frame = app.element('#youtube-embed').children[0];
    assert.equal(app.element('#youtube-embed').hidden, false);
    assert.equal(frame.src, 'https://www.youtube-nocookie.com/embed/abcdefghijk');
    assert.equal(frame.title, 'YouTube video player');
  }
  app.context.setYoutubeEmbed(instagram);
  assert.equal(app.element('#youtube-embed').hidden, true);
  assert.deepEqual(app.element('#youtube-embed').children, []);
});

test('preview loading replaces covers until decoded media is ready, without delaying playback', async () => {
  for (const [type, reducedMotion] of [['video/mp4', false], ['video/mp4', true], ['image/jpeg', false]]) {
    const calls = [];
    const app = application({
      reducedMotion,
      async fetch(url) {
        calls.push(url);
        return new Response('media', { headers: { 'Content-Type': type } });
      }
    });
    app.element('#url').value = instagram;
    const pending = app.context.schedulePreview(true);
    assert.equal(app.element('#preview-loading').hidden, false);
    assert.equal(app.element('#preview-media').hidden, true);
    await pending;
    assert.deepEqual(calls, ['/api/preview'], 'must not request a thumbnail');
    assert.equal(app.element('#preview-loading').hidden, false, 'wait for decoding, not just the HTTP response');
    const item = app.element('#preview-media').children[0];
    if (type === 'image/jpeg') item.onload();
    else item.onloadeddata();
    assert.equal(app.element('#preview-loading').hidden, true);
    assert.equal(app.element('#preview-media').hidden, false);
    assert.equal(item.plays || 0, type === 'video/mp4' && !reducedMotion ? 1 : 0);
    app.fire('#clear');
  }
});

test('preview failures dismiss loading, allow retry, and cleared requests cannot restore old media', async () => {
  let release;
  const app = application({
    fetch: () => new Promise(resolve => { release = resolve; })
  });
  app.element('#url').value = instagram;
  const pending = app.context.schedulePreview(true);
  app.fire('#clear');
  release(new Response('media', { headers: { 'Content-Type': 'video/mp4' } }));
  await pending;
  assert.equal(app.element('#preview').hidden, true);
  assert.equal(app.element('#preview-loading').hidden, true);
  assert.deepEqual(app.element('#preview-media').children, []);

  app.element('#url').value = instagram;
  const failure = app.context.schedulePreview(true);
  release(new Response(JSON.stringify({ error: 'Platform unavailable' }), { status: 503 }));
  await failure;
  assert.equal(app.element('#preview-loading').hidden, true);
  assert.equal(app.element('#retry-preview').hidden, false);
  assert.equal(app.element('#preview-status').textContent, 'Platform unavailable');
});

test('preview sound starts muted, toggles with the speaker, and resets for the next preview', async () => {
  const app = application({
    fetch: async () => new Response('media', { headers: { 'Content-Type': 'video/mp4', 'X-Preview-Audio': '1' } })
  });
  app.element('#url').value = instagram;
  await app.context.schedulePreview(true);
  const video = app.element('#preview-media').children[0];
  video.onloadeddata();
  assert.equal(video.muted, true);
  assert.equal(app.element('#preview-sound').hidden, false);
  assert.equal(app.element('#preview-sound').attributes.get('aria-label'), 'Unmute preview');
  app.fire('#preview-sound');
  video.onvolumechange();
  assert.equal(video.muted, false);
  assert.equal(app.element('#preview-sound').attributes.get('aria-label'), 'Mute preview');
  assert.equal(app.element('#preview-sound').attributes.get('aria-pressed'), 'true');
  await app.context.schedulePreview(true);
  const next = app.element('#preview-media').children[0];
  next.onloadeddata();
  assert.equal(next.muted, true);
  app.fire('#clear');
  assert.equal(app.element('#preview-sound').hidden, true);
});

test('unsupported preview audio is reported instead of pretending unmute works', async () => {
  const app = application({
    fetch: async () => new Response('media', { headers: { 'Content-Type': 'video/mp4', 'X-Preview-Audio': '1' } })
  });
  const create = app.document.createElement;
  app.document.createElement = tag => {
    const item = create(tag);
    if (tag === 'video') item.canPlayType = () => '';
    return item;
  };
  app.element('#url').value = instagram;
  await app.context.schedulePreview(true);
  const video = app.element('#preview-media').children[0];
  video.onloadeddata();
  assert.equal(app.element('#preview-sound').disabled, true);
  assert.match(app.element('#preview-status').textContent, /audio is not supported/);
  app.fire('#preview-sound');
  assert.equal(video.muted, true);
  app.fire('#clear');
});

test('history recovers an active job with ETA and cancels that job rather than the current input', async () => {
  const id = '11111111-1111-1111-1111-111111111111';
  const job = { id, url: youtube, title: 'Sample video', createdAt: new Date().toISOString(),
    status: 'downloading', progress: 'Downloading: 42%', etaSeconds: 80 };
  const calls = [];
  const app = application({
    listJobs: async () => [job],
    async fetch(url, options) {
      calls.push({ url, options });
      job.status = 'cancelled';
      return { ok: true, json: async () => job };
    }
  });
  app.element('#url').value = instagram;
  await app.context.loadDownloadHistory();
  const entry = app.run(`historyRows.get('${id}')`);
  assert.equal(entry.source.textContent, 'Sample video');
  assert.equal(entry.source.href, youtube);
  assert.match(entry.detail.textContent, /42%.*About 2 min left/);
  assert.equal(app.element('#submit').disabled, true);
  assert.equal(app.element('#download-loading').hidden, false);
  await app.context.cancelDownload(id, entry.cancel);
  assert.equal(calls[0].options.method, 'DELETE');
  assert.equal(calls[0].url, `/api/download/${id}`);
  assert.match(entry.detail.textContent, /Cancelled/);
  assert.equal(entry.cancel.hidden, true);
  assert.equal(entry.file.hidden, true);
  assert.equal(app.element('#submit').disabled, false);
  assert.equal(app.element('#download-loading').hidden, true);
  app.run('clearTimeout(historyTimer)');
});

test('history shows ready files and surfaces refresh and cancellation failures', async () => {
  const job = { id: 'ready', url: instagram, title: 'Photo', createdAt: new Date().toISOString(), status: 'ready' };
  let unavailable = false;
  const app = application({
    listJobs: async () => { if (unavailable) throw new Error('Connection lost'); return [job]; },
    fetch: async () => ({ ok: false, json: async () => ({ error: 'Already finished' }) })
  });
  await app.context.loadDownloadHistory();
  const entry = app.run("historyRows.get('ready')");
  assert.equal(entry.file.hidden, false);
  assert.equal(entry.file.href, '/api/download/ready/file');
  await app.context.cancelDownload(job.id, entry.cancel);
  assert.match(app.element('#history-notice').textContent, /Already finished/);
  unavailable = true;
  await app.context.loadDownloadHistory();
  assert.match(app.element('#history-notice').textContent, /Connection lost/);
  assert.equal(app.context.estimatedTime(null), 'Estimating time…');
});

test('browser/manual delivery preserves the original download API payload, loading, and file link', async () => {
  for (const automatic of [true, false]) {
    const calls = [];
    const app = application({
      saved: JSON.stringify({ theme: 'light', systemDownloader: automatic }),
      async fetch(url, options) {
        calls.push({ url, options });
        return { ok: true, json: async () => url === '/api/download' ? { id: 'job' } : { status: 'ready' } };
      }
    });

    app.element('#url').value = automatic ? youtube : instagram;
    const pending = app.fire('#download-form', 'submit', { preventDefault() {} });
    assert.equal(app.element('#submit').disabled, true);
    assert.equal(app.element('#download-loading').hidden, false);
    await pending;
    assert.deepEqual(JSON.parse(calls[0].options.body), { url: app.element('#url').value });
    assert.equal(calls[1].url, '/api/download/job');
    assert.equal(app.links[0].href, '/api/download/job/file');
    assert.equal(app.links[0].clicks || 0, automatic ? 1 : 0);
    assert.equal(app.element('#submit').disabled, false);
    assert.equal(app.element('#download-loading').hidden, true);
  }
});

test('sends a custom crop and a source-time clip together; rejects a reversed range before posting', async () => {
  const posts = [];
  const app = application({ async fetch(url, options) {
    if (url === '/api/download') posts.push(JSON.parse(options.body));
    return { ok: true, json: async () => url === '/api/download' ? { id: 'job' } : { status: 'ready' } };
  } });
  app.element('#url').value = youtube;
  app.element('#aspect-ratio').value = 'custom';
  app.element('#custom-ratio').value = '4:5';
  app.element('#duration-mode').value = 'clip';
  app.element('#clip-start').value = '1:05';
  app.element('#clip-end').value = '1:00';
  await app.context.loadDownloadHistory();
  const submit = () => app.fire('#download-form', 'submit', { preventDefault() {} });
  await submit();
  assert.equal(posts.length, 0);
  app.element('#clip-end').value = '1:08.5';
  await submit();
  assert.deepEqual(posts, [{ url: youtube, aspectRatio: '4:5', clip: { start: 65, end: 68.5 } }]);
});

test('timed framing submits source-time moves, rejects overlaps, and omits the schedule when switching modes', async () => {
  const posts = [];
  const app = application({ async fetch(url, options) {
    if (url === '/api/download') posts.push(JSON.parse(options.body));
    return { ok: true, json: async () => url === '/api/download' ? { id: 'job' } : { status: 'ready' } };
  } });
  const row = (start, end, position) => {
    const fields = { '.move-start': { value: start }, '.move-end': { value: end }, '.move-position': { value: position } };
    return { querySelector: key => fields[key] };
  };
  app.element('#url').value = youtube;
  app.element('#aspect-ratio').value = '9:16';
  app.element('#framing-mode').value = 'timed';
  app.element('#pan-start').value = '50';
  const second = row('0:06', '0:10', '75');
  app.element('#pan-moves').replaceChildren(row('0:05', '0:07', '0'), second);
  await app.context.loadDownloadHistory();
  assert.equal(app.element('#submit').disabled, true);
  assert.match(app.element('#export-hint').textContent, /overlap/);
  second.querySelector('.move-start').value = '0:08';
  const submit = () => app.fire('#download-form', 'submit', { preventDefault() {} });
  await submit();
  assert.deepEqual(posts[0].framing, { mode: 'timed', startPosition: 50, moves: [
    { start: 5, end: 7, position: 0 }, { start: 8, end: 10, position: 75 }
  ] });
  app.element('#framing-mode').value = 'center';
  await submit();
  assert.deepEqual(posts[1].framing, { mode: 'center' });
  app.element('#aspect-ratio').value = '';
  await submit();
  assert.deepEqual(posts[2], { url: youtube });
  const older = application({ manualFraming: false });
  older.element('#url').value = youtube;
  older.element('#aspect-ratio').value = '9:16';
  older.element('#framing-mode').value = 'center';
  await older.context.loadDownloadHistory();
  assert.equal(older.element('#submit').disabled, true);
  assert.match(older.element('#export-hint').textContent, /restart/i);
});

test('does not send edits to an older server that would return an unedited download', async () => {
  const app = application({ videoEdits: false });
  await app.context.loadDownloadHistory();
  app.element('#url').value = youtube;
  app.element('#aspect-ratio').value = '1:1';
  app.fire('#aspect-ratio', 'change');
  assert.equal(app.element('#submit').disabled, true);
  assert.match(app.element('#export-hint').textContent, /restart/i);
  app.element('#aspect-ratio').value = '';
  app.fire('#aspect-ratio', 'change');
  assert.equal(app.element('#submit').disabled, false);
});

test('visual framing uses the clip clock, edits by keyboard, and discards the draft when the ratio changes', async () => {
  const posts = [], deleted = [];
  const id = '11111111-1111-4111-8111-111111111111';
  const app = application({ async fetch(url, opts) {
    if (opts?.method === 'DELETE') { deleted.push(url); return { ok: true }; }
    if (opts?.method === 'POST') posts.push(JSON.parse(opts.body));
    if (url === '/api/editor') return Response.json({ id, ...posts[0].clip, width: 320, height: 160, crop: [160, 160], audio: true, audioCodec: posts[0].audioCodec });
    return { ok: true, json: async () => url === '/api/download' ? { id: 'job' } : { status: 'ready' } };
  } });
  app.element('#url').value = instagram;
  app.element('#aspect-ratio').value = '1:1';
  app.element('#duration-mode').value = 'clip';
  app.element('#clip-start').value = '1:01.029';
  app.element('#clip-end').value = '1:05';
  app.element('#framing-mode').value = 'keyframes';
  app.element('#editor-video').canPlayType = mime => mime.includes('"mp3"') ? 'probably' : '';
  await app.context.loadDownloadHistory();
  await app.fire('#editor-open');
  const spec = { url: instagram, aspectRatio: '1:1', clip: { start: 61.029, end: 65 } };
  assert.deepEqual(posts[0], { ...spec, audioCodec: 'mp3' });
  assert.equal(app.element('#submit').disabled, true, 'wait for playable source footage');
  const video = app.element('#editor-video');
  video.duration = 3.971;
  video.currentSrc = video.src;
  app.fire('#editor-video', 'loadeddata');
  assert.equal(app.element('#submit').disabled, false);
  assert.equal(video.muted, false, 'editor playback starts with sound');
  assert.equal(app.element('#editor-sound').disabled, false);
  app.fire('#editor-sound');
  app.fire('#editor-video', 'volumechange');
  assert.equal(video.muted, true);
  assert.equal(app.element('#editor-sound').textContent, 'Unmute');
  app.fire('#editor-time', 'keydown', { key: 'ArrowRight', shiftKey: true, preventDefault() {} });
  assert.equal(video.currentTime, 1, 'seek relative to clip start');
  app.element('#editor-focus').value = '92';
  app.fire('#editor-focus', 'input');
  await app.fire('#download-form', 'submit', { preventDefault() {} });
  assert.deepEqual(posts[1], { ...spec, editorId: id, framing: { mode: 'keyframes', points: [
    { time: 61.029, position: 50 }, { time: 62.029, position: 92 }
  ] } });
  app.fire('#editor-remove');
  assert.equal(app.element('#editor-markers').children.length, 1);
  app.element('#aspect-ratio').value = '4:5';
  app.fire('#aspect-ratio', 'change');
  assert.deepEqual(deleted, [`/api/editor/${id}`]);
  assert.equal(app.element('#submit').disabled, true);
});

test('a cancelled editor preparation cannot reopen a discarded draft or enable downloading', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let signal, finish, discarded;
  const app = application({ async fetch(url, opts) {
    if (opts.method === 'DELETE') { discarded = url; return { ok: true }; }
    signal = opts.signal;
    return new Promise(resolve => { finish = resolve; });
  } });
  app.element('#url').value = instagram;
  app.element('#aspect-ratio').value = '1:1';
  app.element('#framing-mode').value = 'keyframes';
  await app.context.loadDownloadHistory();
  const pending = app.fire('#editor-open');
  app.fire('#editor-close');
  assert.equal(signal.aborted, true);
  finish(Response.json({ id, start: 0, end: 2, width: 100, height: 50, crop: [50, 50] }));
  await pending;
  assert.equal(discarded, `/api/editor/${id}`);
  assert.equal(app.element('#editor-workspace').hidden, true);
  assert.equal(app.element('#submit').disabled, true);
});

test('editor loading replaces transfer metrics with clip preparation metrics and clears them on interruption', async () => {
  let stream;
  const app = application({ async fetch(url, opts) {
    assert.equal(opts.headers.Accept, 'application/x-ndjson');
    return new Response(new ReadableStream({ start(c) { stream = c; } }),
      { headers: { 'Content-Type': 'application/x-ndjson' } });
  } });
  app.element('#url').value = instagram;
  app.element('#aspect-ratio').value = '1:1';
  app.element('#framing-mode').value = 'keyframes';
  await app.context.loadDownloadHistory();
  const loading = app.fire('#editor-open');
  const write = async text => { stream.enqueue(Buffer.from(text)); await new Promise(resolve => setImmediate(resolve)); };
  await write('{"stage":"source","percent":42,');
  await write('"etaSeconds":17}\n');
  assert.match(app.element('#editor-estimate').textContent, /42%.*17s left/);
  assert.equal(app.element('#editor-progress').hidden, false);
  await write('{"stage":"inspect","percent":null,"etaSeconds":null}\n');
  assert.match(app.element('#editor-estimate').textContent, /Estimating/);
  assert.doesNotMatch(app.element('#editor-estimate').textContent, /42%|17s/);
  await write('{"stage":"encode","percent":20,"etaSeconds":8}\n');
  assert.match(app.element('#editor-status').textContent, /edit copy/i);
  assert.match(app.element('#editor-estimate').textContent, /20%.*8s left/);
  stream.close();
  await loading;
  assert.equal(app.element('#editor-progress').hidden, true);
  assert.match(app.element('#editor-status').textContent, /interrupted/i);
  assert.equal(app.element('#submit').disabled, true);
});

test('folder saving streams bytes, uses the server filename, and never overwrites an existing file', async () => {
  const bytes = [];
  let closed = false;
  const app = application({
    fetch: async () => new Response('media bytes', { headers: { 'Content-Disposition': "attachment; filename*=UTF-8''My%20video.mkv" } })
  });
  const directory = {
    async getFileHandle(name, options) {
      assert.equal(name, 'My video.mkv');
      if (!options?.create) throw new DOMException('Missing', 'NotFoundError');
      return { createWritable: async () => new WritableStream({
        write(chunk) { bytes.push(Buffer.from(chunk)); },
        close() { closed = true; }
      }) };
    }
  };
  assert.equal(await app.context.saveToDirectory('/file', directory), 'My video.mkv');
  assert.equal(Buffer.concat(bytes).toString(), 'media bytes');
  assert.equal(closed, true);
  await assert.rejects(app.context.saveToDirectory('/file', {
    async getFileHandle(name, options) { assert.equal(options, undefined); return {}; }
  }), /already exists/);
});

test('write failure never reports Saved and retains a browser download fallback', async () => {
  const app = application({ fetch: async () => new Response('media') });
  await app.context.deliverDownload('job', {
    systemDownloader: false,
    directory: {
      name: 'Selected folder',
      async getFileHandle(name, options) {
        if (!options?.create) throw new DOMException('Missing', 'NotFoundError');
        return { createWritable: async () => new WritableStream({ close() { throw new Error('Disk full'); } }) };
      }
    }
  });
  assert.match(app.element('#status').textContent, /could not be saved.*Disk full/);
  assert.equal(app.element('#status').className, 'status error');
  assert.equal(app.links[0].href, '/api/download/job/file');
});

test('denied folder access prevents starting a backend job, and corrupt preferences are surfaced', async () => {
  let requests = 0;
  const app = application({
    saved: JSON.stringify({ theme: 'light', systemDownloader: false }),
    async fetch() { requests++; }
  });
  app.context.testDirectory = { queryPermission: async () => 'prompt', requestPermission: async () => 'denied' };
  app.run('saveDirectory = testDirectory');
  app.element('#url').value = youtube;
  await app.fire('#download-form', 'submit', { preventDefault() {} });
  assert.equal(requests, 0);
  assert.equal(app.element('#download-loading').hidden, true);
  assert.match(app.element('#status').textContent, /Folder access was not granted/);
  const corrupt = application({ saved: '{invalid' });
  assert.equal(corrupt.element('#preferences-notice').hidden, false);
  assert.equal(corrupt.warnings.length, 1);
});
