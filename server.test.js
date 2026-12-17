'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createServer, parseMediaLink, stopDownloader } = require('./server');

const video = 'https://www.youtube.com/watch?v=abcdefghijk';

function browserClient(base) {
  let cookie;
  return async (path, options = {}) => {
    const headers = { ...(options.headers || {}) };
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(`${base}${path}`, { ...options, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0];
    return response;
  };
}

test('keeps YouTube cookies private to one browser and deletes temporary cookie files after preview and download', async t => {
  let previewCookieFile;
  let previewCookieText;
  let previewMode;
  let downloadCookieFile;
  let downloadCookieText;
  let downloadMode;
  const server = createServer({
    check() { return 'python'; },
    async preview(media) {
      previewCookieFile = media.cookieFile;
      assert.ok(previewCookieFile, 'connected session should receive a short-lived preview cookie file');
      previewCookieText = await fs.readFile(previewCookieFile, 'utf8');
      previewMode = (await fs.stat(previewCookieFile)).mode & 0o777;
      return { type: 'video/mp4', data: Buffer.from('private-preview'), carousel: false, audio: false, duration: 1 };
    },
    async download(media, directory) {
      downloadCookieFile = media.cookieFile;
      assert.ok(downloadCookieFile, 'connected session should receive a short-lived download cookie file');
      downloadCookieText = await fs.readFile(downloadCookieFile, 'utf8');
      downloadMode = (await fs.stat(downloadCookieFile)).mode & 0o777;
      const file = path.join(directory, 'cookie-test.mkv');
      await fs.writeFile(file, 'private-download');
      return file;
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const browserA = browserClient(base);
  const browserB = browserClient(base);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const initialA = await (await browserA('/api/youtube-auth')).json();
  const initialB = await (await browserB('/api/youtube-auth')).json();
  assert.equal(initialA.connected, false);
  assert.equal(initialB.connected, false);

  const invalid = await browserB('/api/youtube-auth', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '# Netscape HTTP Cookie File\n.example.invalid\tTRUE\t/\tTRUE\t1893456000\tSID\tfake\n'
  });
  assert.equal(invalid.status, 400, 'cookies for unrelated domains must be rejected');

  const cookieText = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1893456000\tLOGIN_INFO\tfake-session\n.google.com\tTRUE\t/\tTRUE\t1893456000\tSID\tfake-google-session\n';
  const connected = await browserA('/api/youtube-auth', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: cookieText
  });
  assert.equal(connected.status, 200);
  assert.equal((await connected.json()).connected, true);
  assert.equal((await (await browserA('/api/youtube-auth')).json()).connected, true);
  assert.equal((await (await browserB('/api/youtube-auth')).json()).connected, false);

  const previewResponse = await browserA('/api/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: video })
  });
  assert.equal(previewResponse.status, 200);
  assert.equal(await previewResponse.text(), 'private-preview');
  assert.equal(previewCookieText, cookieText);
  assert.equal(previewMode, 0o600);
  await assert.rejects(fs.stat(previewCookieFile), error => error.code === 'ENOENT');

  const start = await browserA('/api/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: video })
  });
  assert.equal(start.status, 202);
  const { id } = await start.json();
  let job;
  for (let i = 0; i < 50; i++) {
    job = await (await browserA('/api/download/' + id)).json();
    if (job.status === 'ready' || job.status === 'error') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(job.status, 'ready');
  assert.equal(downloadCookieText, cookieText);
  assert.equal(downloadMode, 0o600);
  await assert.rejects(fs.stat(downloadCookieFile), error => error.code === 'ENOENT');

  const disconnected = await browserA('/api/youtube-auth', { method: 'DELETE' });
  assert.equal(disconnected.status, 200);
  assert.equal((await disconnected.json()).connected, false);
  assert.equal((await (await browserA('/api/youtube-auth')).json()).connected, false);
  assert.equal((await (await browserB('/api/youtube-auth')).json()).connected, false);
});

test('accepts individual YouTube URLs and rejects other addresses', () => {
  for (const url of [video, 'https://youtu.be/abcdefghijk', 'https://youtube.com/shorts/abcdefghijk']) {
    assert.deepEqual(parseMediaLink(url), { platform: 'youtube', url });
  }
  for (const url of ['https://youtube.com.evil.test/watch?v=abcdefghijk', 'https://youtube.com/playlist?list=abc', 'http://youtu.be/abcdefghijk', 'https://youtube.com/watch?v=bad', null]) {
    assert.equal(parseMediaLink(url), null);
  }
});

test('recognizes individual Instagram posts, strips tracking, and excludes other links', () => {
  for (const [link, target] of [
    ['https://instagram.com/p/Post_123/?img_index=2', 'p/Post_123'],
    ['https://www.instagram.com/reel/Video-1/?igsh=abc', 'reel/Video-1'],
    ['https://www.instagram.com/creator/reels/Video-1/', 'reel/Video-1'],
    ['https://www.instagram.com/share/reel/Abc_12/?x=1', 'share/reel/Abc_12']
  ]) {
    assert.deepEqual(parseMediaLink(link), { platform: 'instagram', url: `https://www.instagram.com/${target}/` });
  }
  for (const link of ['https://instagram.com/creator/', 'https://instagram.com/stories/creator/123/',
    'https://instagram.com/p/', 'https://instagram.com/p/id/extra', 'https://other.invalid/p/id',
    'https://instagram.com.other.invalid/p/id', 'https://me@instagram.com/p/id', 'https://instagram.com:8443/p/id']) {
    assert.equal(parseMediaLink(link), null);
  }
});

test('isolates multiple browser sessions and allows concurrent users without sharing jobs or files', async t => {
  const directories = [];
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const server = createServer({
    check() { return 'python'; },
    async download(media, directory) {
      directories.push(directory);
      await wait;
      const file = path.join(directory, media.platform + '-video.mkv');
      await fs.writeFile(file, media.platform + ' private sample');
      return file;
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const firstBrowser = browserClient(base);
  const secondBrowser = browserClient(base);
  t.after(async () => {
    release();
    await new Promise(resolve => server.close(resolve));
    for (const directory of directories) await fs.rm(directory, { recursive: true, force: true });
  });

  const page = await firstBrowser('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('set-cookie'), /fd_session=.*HttpOnly.*SameSite=Lax/);
  assert.match(page.headers.get('content-security-policy'), /frame-src 'self' https:\/\/www\.youtube-nocookie\.com;/);

  const badOrigin = await firstBrowser('/api/download', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.test' },
    body: JSON.stringify({ url: video })
  });
  assert.equal(badOrigin.status, 403);

  const first = await firstBrowser('/api/download', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://instagram.com/p/TestPost/?igsh=abc' })
  });
  assert.equal(first.status, 202);
  const firstId = (await first.json()).id;

  const sameBrowserSecondJob = await firstBrowser('/api/download', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: video })
  });
  assert.equal(sameBrowserSecondJob.status, 409, 'one browser session can run one download at a time');

  const secondPage = await secondBrowser('/');
  assert.equal(secondPage.status, 200);
  const second = await secondBrowser('/api/download', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: video })
  });
  assert.equal(second.status, 202, 'a different browser can start while the first browser is downloading');
  const secondId = (await second.json()).id;
  assert.notEqual(firstId, secondId);

  const firstHistory = await (await firstBrowser('/api/download')).json();
  const secondHistory = await (await secondBrowser('/api/download')).json();
  assert.equal(firstHistory.jobs.length, 1);
  assert.equal(firstHistory.jobs[0].id, firstId);
  assert.equal(secondHistory.jobs.length, 1);
  assert.equal(secondHistory.jobs[0].id, secondId);

  assert.equal((await firstBrowser(`/api/download/${secondId}`)).status, 404);
  assert.equal((await secondBrowser(`/api/download/${firstId}`)).status, 404);
  assert.equal((await firstBrowser(`/api/download/${secondId}/file`)).status, 404);
  assert.equal((await secondBrowser(`/api/download/${firstId}/file`)).status, 404);

  release();
  async function waitForReady(client, id) {
    let job;
    for (let i = 0; i < 100; i++) {
      job = await (await client(`/api/download/${id}`)).json();
      if (job.status === 'ready' || job.status === 'error') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return job;
  }
  assert.equal((await waitForReady(firstBrowser, firstId)).status, 'ready');
  assert.equal((await waitForReady(secondBrowser, secondId)).status, 'ready');

  const firstFile = await firstBrowser(`/api/download/${firstId}/file`);
  const secondFile = await secondBrowser(`/api/download/${secondId}/file`);
  assert.equal(firstFile.status, 200);
  assert.equal(secondFile.status, 200);
  assert.equal(await firstFile.text(), 'instagram private sample');
  assert.equal(await secondFile.text(), 'youtube private sample');
});

test('reports missing dependencies before starting a job', async t => {
  const server = createServer({ check() { throw new Error('Missing yt-dlp'); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/download`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: video })
  });

  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Missing yt-dlp/);
});

test('previews use validated links and return inline media without starting a download', async t => {
  const seen = [];
  const server = createServer({
    check() { return 'python'; },
    async preview(media) {
      seen.push(media);
      const photo = media.platform === 'instagram';
      return { data: Buffer.from('preview bytes'), type: photo ? 'image/jpeg' : 'video/mp4', carousel: photo, audio: !photo };
    },
    download() { assert.fail('Preview must not start a download'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = browserClient(`http://127.0.0.1:${server.address().port}`);
  const post = url => client('/api/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url })
  });
  assert.equal((await post('https://example.com/movie.mp4')).status, 400);
  for (const [url, type, carousel] of [[video, 'video/mp4', '0'],
    ['https://instagram.com/p/Post_123/?igsh=abc', 'image/jpeg', '1']]) {
    const response = await post(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), type);
    assert.equal(response.headers.get('x-preview-carousel'), carousel);
    assert.equal(response.headers.get('x-preview-audio'), type === 'video/mp4' ? '1' : '0');
    assert.equal(await response.text(), 'preview bytes');
  }
  assert.deepEqual(seen, [{ platform: 'youtube', url: video },
    { platform: 'instagram', url: 'https://www.instagram.com/p/Post_123/' }]);
});

test('delivers the cover and first video bytes before rendering finishes, then reuses a completed loop', async t => {
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const server = createServer({
    check() { return 'python'; },
    cover(media) {
      assert.equal(media.url, video);
      return { type: 'image/jpeg', data: Buffer.from('cover') };
    },
    async preview(media, engine, python, signal, write) {
      calls++;
      write(Buffer.from('first'), false, true, 85);
      await gate;
      write(Buffer.from('last'), false, true);
      return { type: 'video/mp4', data: Buffer.from('firstlast'), carousel: false, audio: true, duration: 85 };
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = browserClient(`http://127.0.0.1:${server.address().port}`);
  const post = (path, url = video) => client(`/api/preview${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
    signal: AbortSignal.timeout(4000)
  });
  try {
    const stream = await post('');
    assert.equal(stream.headers.get('content-length'), null);
    assert.equal(stream.headers.get('x-preview-audio'), '1');
    assert.equal(stream.headers.get('x-source-duration'), '85');
    const reader = stream.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'first');
    assert.equal(await (await post('/cover')).text(), 'cover');
    assert.equal((await post('/cover', 'https://other.invalid/file')).status, 400);
    release();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'last');
    assert.ok((await reader.read()).done);
    const replay = await post('', 'https://youtu.be/abcdefghijk');
    assert.equal(replay.headers.get('content-length'), '9');
    assert.equal(replay.headers.get('x-preview-audio'), '1');
    assert.equal(replay.headers.get('x-source-duration'), '85');
    assert.equal(await replay.text(), 'firstlast');
    assert.equal(calls, 1);
  } finally { release(); }
});

test('exposes YouTube transfer progress only while a download is running', async t => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  let directory;
  const server = createServer({
    check() { return 'python'; },
    async download(media, dir, report) {
      directory = dir;
      report('Downloading video and audio: 42%');
      await wait;
      throw new Error("HTTPSConnectionPool(host='cdn.example', port=443): Read timed out. Giving up after 2 retries");
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    release();
    await new Promise(resolve => server.close(resolve));
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  });
  const client = browserClient(`http://127.0.0.1:${server.address().port}`);
  const start = await client('/api/download', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: video }) });
  const { id } = await start.json();
  const status = () => client(`/api/download/${id}`).then(r => r.json());
  let running;
  for (let i = 0; i < 50; i++) {
    running = await status();
    if (/42%/.test(running.progress || '')) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.match(running.progress, /42%/);
  release();
  let failure;
  for (let i = 0; i < 50; i++) {
    failure = await status();
    if (failure.status === 'error') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(failure.status, 'error');
  assert.equal(failure.progress, undefined);
  assert.match(failure.error, /YouTube.*try the download again/i);
  assert.doesNotMatch(failure.error, /HTTPSConnectionPool|cdn\.example/);
});

test('history exposes source, title and real ETA; cancellation keeps the slot until the worker stops and removes partial files', async t => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const directories = [];
  let report;
  const server = createServer({
    check() { return 'python'; },
    async download(media, directory, progress, engine, signal) {
      directories.push(directory);
      report = progress;
      progress('Downloading video and audio: 42%');
      progress({ title: 'The sample video', etaSeconds: 80 });
      const file = path.join(directory, 'partial.mp4');
      await fs.writeFile(file, 'partial');
      await wait;
      signal.throwIfAborted();
      return file;
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    release();
    await new Promise(resolve => server.close(resolve));
    for (const directory of directories) await fs.rm(directory, { recursive: true, force: true });
  });
  const client = browserClient(`http://127.0.0.1:${server.address().port}`);
  const start = () => client('/api/download', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: video }) });
  const { id } = await (await start()).json();
  const status = () => client(`/api/download/${id}`).then(response => response.json());
  let history, historyJob;
  for (let i = 0; i < 50; i++) {
    history = await (await client('/api/download')).json();
    historyJob = history.jobs.find(job => job.id === id);
    if (historyJob?.title === 'The sample video') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(historyJob.id, id);
  assert.equal(historyJob.url, video);
  assert.equal(historyJob.title, 'The sample video');
  assert.equal(historyJob.directory, undefined);
  let activeJob;
  for (let i = 0; i < 50; i++) {
    activeJob = await status();
    if (activeJob.etaSeconds !== null) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(activeJob.etaSeconds > 0 && activeJob.etaSeconds <= 80);
  report('Combining streams...');
  assert.equal((await status()).etaSeconds, null, 'merging has no transfer ETA');
  const badOrigin = await client(`/api/download/${id}`, { method: 'DELETE', headers: { Origin: 'https://other.invalid' } });
  assert.equal(badOrigin.status, 403);
  assert.equal((await client(`/api/download/${id}`, { method: 'DELETE' })).status, 202);
  assert.equal((await status()).status, 'cancelling');
  assert.equal((await start()).status, 409);
  release();
  let job;
  for (let i = 0; i < 50; i++) {
    job = await status();
    if (job.status === 'cancelled') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(job.status, 'cancelled');
  assert.equal(job.progress, undefined);
  assert.equal(job.etaSeconds, null);
  for (let i = 0; i < 50; i++) {
    try { await fs.access(directories[0]); }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await assert.rejects(fs.access(directories[0]), { code: 'ENOENT' });
  assert.equal((await client(`/api/download/${id}/file`)).status, 409);
  assert.equal((await client(`/api/download/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await start()).status, 202);
});

test('cancellation stops the worker and its child process, not just the parent', async t => {
  const worker = spawn(process.execPath, ['-e',
    "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'ignore'}); console.log(child.pid); setInterval(() => {}, 1000);"
  ], { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  let descendant;
  t.after(async () => {
    if (worker.exitCode === null && worker.signalCode === null) await stopDownloader(worker);
    if (descendant) {
      try { process.kill(descendant, 0); await stopDownloader({ pid: descendant }); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const [data] = await once(worker.stdout, 'data', { signal: controller.signal });
    descendant = Number(data.toString().trim());
    assert.ok(Number.isInteger(descendant) && descendant > 0);
    const closed = once(worker, 'close');
    await stopDownloader(worker);
    await closed;
    for (let i = 0; i < 50; i++) {
      try { process.kill(descendant, 0); }
      catch (error) {
        if (error.code === 'ESRCH') { descendant = undefined; break; }
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(descendant, undefined, 'the nested downloader process must also exit');
  } finally { clearTimeout(timeout); }
});
