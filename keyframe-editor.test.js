'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { createServer } = require('./server');
const { readEditOptions, prepareEditorVideo } = require('./video-export');

test('keyframes use strictly ordered source times, beginning at the export start', () => {
  const parse = points => readEditOptions({ aspectRatio: '1:1', clip: { start: 5, end: 9 }, framing: { mode: 'keyframes', points } });
  const first = { time: 5, position: 15 };
  assert.deepEqual(parse([first]).framing.points, [first]);
  for (const points of [[], [{ ...first, time: 0 }], [first, first], [first, { time: 10, position: 50 }],
    [first, { time: 7, position: -1 }]]) assert.throws(() => parse(points), /keyframe/i);
});

test('editor serves seekable source-time footage and exports its crop keys without downloading twice', async t => {
  const os = require('node:os');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-test-'));
  t.mock.method(os, 'tmpdir', () => dir);
  let downloads = 0;
  const server = createServer({ check: () => 'fixture', async download(media, dir, report) {
    downloads++;
    report('Downloading video and audio: 42% - 21.0 MiB received.');
    report({ etaSeconds: 17 });
    const file = path.join(dir, 'source.mp4');
    await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
      "nullsrc=s=192x64:r=8:d=8,geq=lum='40+X*120/191+4*T':cb=128:cr=128,pad=192:96:0:16:black",
      '-c:v', 'libx264', '-crf', '12', file]);
    return file;
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const spec = { url: 'https://youtu.be/abcdefghijk', aspectRatio: '1:1', clip: { start: 2, end: 6 } };
  const post = (route, body) => fetch(`${base}/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const preparation = await fetch(`${base}/editor`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' }, body: JSON.stringify(spec) });
  assert.equal(preparation.status, 200);
  assert.match(preparation.headers.get('content-type'), /ndjson/);
  const events = (await preparation.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(e => e.stage === 'source' && e.percent === 42 && e.etaSeconds === 17));
  assert.ok(events.some(e => e.stage === 'encode' && e.percent >= 85 && e.percent <= 99 && Number.isFinite(e.etaSeconds)),
    'FFmpeg should report a measured percentage and ETA relative to the four-second clip');
  const draft = events.at(-1);
  assert.equal(draft.audio, false, 'a video-only source should still open without an audio track');
  assert.deepEqual([draft.start, draft.end, draft.width, draft.height, draft.crop], [2, 6, 192, 64, [64, 64]]);
  const proxy = `${base}/editor/${draft.id}/video`;
  const bytes = await fetch(proxy, { headers: { Range: 'bytes=0-15' } });
  assert.equal(bytes.status, 206);
  assert.match(bytes.headers.get('content-range'), /^bytes 0-15\/\d+$/);
  assert.equal(Buffer.from(await bytes.arrayBuffer()).toString('ascii', 4, 8), 'ftyp');
  assert.equal((await fetch(proxy, { headers: { Range: 'bytes=999999999-' } })).status, 416);
  const edits = { editorId: draft.id, framing: { mode: 'keyframes', points: [
    { time: 2, position: 0 }, { time: 3, position: 0 }, { time: 5, position: 100 }
  ] } };
  assert.equal((await post('download', { ...spec, ...edits, aspectRatio: '9:16' })).status, 409);
  const job = await post('download', { ...spec, ...edits });
  assert.equal(job.status, 202);
  const { id } = await job.json();
  async function decode(response, name) {
    const file = path.join(dir, name);
    await fs.writeFile(file, Buffer.from(await response.arrayBuffer()));
    return (await exec('ffmpeg', ['-nostdin', '-v', 'error', '-i', file, '-vf', 'extractplanes=y', '-f', 'rawvideo', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 1024 * 1024 })).stdout;
  }
  const frames = await decode(await fetch(proxy), 'proxy.mp4');
  assert.equal(frames.length, 32 * 192 * 64);
  assert.ok(Math.abs(frames[32 * 192 + 32] - (40 + 32 * 120 / 191 + 8)) < 4, 'proxy must start at source time 2');
  assert.equal((await fetch(`${base}/editor/${draft.id}`, { method: 'DELETE' })).status, 204);
  let status;
  for (let i = 0; i < 400; i++) {
    status = await (await fetch(`${base}/download/${id}`)).json();
    if (status.status !== 'downloading') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(status.status, 'ready', status.error);
  const exported = await decode(await fetch(`${base}/download/${id}/file`), 'export.mp4');
  assert.equal(exported.length, 32 * 64 * 64);
  for (const [frame, offset] of [[0, 0], [8, 0], [16, 64], [24, 128], [31, 128]]) {
    const actual = exported[frame * 64 * 64 + 32 * 64 + 32];
    const expected = frames[frame * 192 * 64 + 32 * 192 + 32 + offset];
    assert.ok(Math.abs(actual - expected) < 4, `export disagrees with editor at source time ${2 + frame / 8}s`);
  }
  assert.equal(downloads, 1);
  assert.equal((await post('download', { ...spec, ...edits })).status, 410);
});

test('editor playback keeps the source soundtrack in sync for a full video and a source-time clip', async t => {
  const dir = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'editor-audio-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const source = path.join(dir, 'tones.mkv');
  await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x80:r=12:d=4',
    '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*if(lt(t\\,2)\\,300\\,900)*t):s=48000:d=4',
    '-c:v', 'libx264', '-c:a', 'pcm_s16le', source]);
  for (const clip of [undefined, { start: 1.5, end: 3.5 }]) {
    const audioCodec = clip ? 'mp3' : 'aac';
    const { proxy, info } = await prepareEditorVideo(source, { aspectRatio: '1:1', clip }, dir, new AbortController().signal, () => {}, audioCodec);
    const { stdout, stderr } = await exec('ffmpeg', ['-nostdin', '-hide_banner', '-i', proxy,
      '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], { encoding: 'buffer' });
    assert.match(stderr.toString(), clip ? /Audio: mp3/ : /Audio: aac \(LC\)/);
    assert.equal(info.audio, true);
    assert.ok(Math.abs(stdout.length / 16000 - (info.end - info.start)) < 0.06, 'audio duration must match the edit');
    for (const [seconds, hz] of [[0.15, 300], [2.25 - info.start, 900]]) {
      let crossings = 0;
      const start = Math.round(seconds * 8000);
      for (let i = start; i < start + 1600; i++) {
        if (stdout.readInt16LE(2 * i) <= 0 && stdout.readInt16LE(2 * i + 2) > 0) crossings++;
      }
      assert.ok(Math.abs(crossings * 5 - hz) < 15, `expected audible ${hz} Hz at editor time ${seconds}`);
    }
  }
});

test('editor streams progress before the source finishes and preserves errors for stream and JSON clients', async t => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const server = createServer({ check: () => 'fixture', async download(media, dir, report) {
    report('Downloading stream: 25.5% at 2MiB/s ETA 01:04');
    await waiting;
    throw new Error('Source unavailable');
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { release(); server.close(resolve); }));
  const post = accept => fetch(`http://127.0.0.1:${server.address().port}/api/editor`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: accept }, body: JSON.stringify({ url: 'https://youtu.be/abcdefghijk', aspectRatio: '1:1' }),
    signal: AbortSignal.timeout(6000) });
  const response = await post('application/x-ndjson');
  const reader = response.body.getReader();
  let text = '';
  while (!text.includes('"etaSeconds":64')) {
    const { value, done } = await reader.read();
    assert.ok(!done, 'expected a live transfer update');
    text += Buffer.from(value).toString();
  }
  assert.match(text, /"percent":25\b/);
  release();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += Buffer.from(value).toString();
  }
  assert.match(JSON.parse(text.trim().split('\n').at(-1)).error, /Source unavailable/);
  const legacy = await post('application/json');
  assert.equal(legacy.status, 422);
  assert.match((await legacy.json()).error, /Source unavailable/);
});
