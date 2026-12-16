'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { createServer } = require('./server');
const { exportVideo, readEditOptions } = require('./video-export');

test('manual framing rejects overlapping, out-of-clip, or invalid move positions', () => {
  const clip = { start: 5, end: 15 };
  const plan = moves => ({ mode: 'timed', startPosition: 50, moves });
  const move = { start: 6, end: 8, position: 0 };
  const parse = framing => readEditOptions({ aspectRatio: '1:1', clip, framing });
  assert.throws(() => readEditOptions({ framing: { mode: 'center' } }), /ratio/i);
  for (const framing of [plan([]), plan([{ ...move, position: 101 }]), plan([{ ...move, start: 4 }]),
    plan([move, { start: 7, end: 10, position: 100 }]), plan([{ ...move, end: 16 }]),
    { ...plan([move]), startPosition: '50' }, { mode: 'unknown' }]) {
    assert.throws(() => parse(framing), /fram|move|position/i);
  }
  const frame = plan([move, { start: 8, end: 13, position: 75 }]);
  assert.deepEqual(parse(frame).framing, frame);
});

test('manual exports hold center or pan only in the specified source-time windows', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'framedrop-timed-moves-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const clip = { start: 1, end: 5 };
  const timed = { mode: 'timed', startPosition: 25, moves: [
    { start: 1.5, end: 2.5, position: 0 }, { start: 3, end: 4.5, position: 100 }
  ] };
  for (const vertical of [false, true]) {
    const source = path.join(dir, vertical ? 'portrait.mp4' : 'landscape.mp4');
    await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
      `nullsrc=s=${vertical ? '64x192' : '192x64'}:r=8:d=6,geq=lum='40+${vertical ? 'Y' : 'X'}*160/191':cb=128:cr=128`,
      '-c:v', 'libx264', '-crf', '12', source]);
    for (const framing of vertical ? [timed] : [timed, { mode: 'center' }]) {
      const output = await exportVideo(source, { aspectRatio: '1:1', clip, framing }, () => {}, signal);
      const { stdout } = await exec('ffmpeg', ['-nostdin', '-v', 'error', '-i', output,
        '-vf', 'extractplanes=y', '-f', 'rawvideo', 'pipe:1'], { encoding: 'buffer' });
      assert.equal(stdout.length, 32 * 64 * 64);
      // Check the center pixel against the source gradient, not against the renderer's expression.
      for (const [frame, position] of [[0, 25], [3, 25], [4, 25], [8, 12.5], [12, 0],
        [15, 0], [16, 0], [22, 50], [28, 100], [31, 100]]) {
        const x = 32 + 128 * (framing.mode === 'center' ? 50 : position) / 100;
        const actual = stdout[frame * 64 * 64 + 32 * 64 + 32];
        assert.ok(Math.abs(actual - (40 + x * 160 / 191)) < 4,
          `${framing.mode} ${vertical ? 'vertical' : 'horizontal'}: wrong crop at source time ${clip.start + frame / 8}s (luma ${actual})`);
      }
    }
    if (!vertical) {
      await assert.rejects(exportVideo(source, { aspectRatio: '1:1', framing: {
        ...timed, moves: [{ start: 1, end: 7, position: 0 }] } }, () => {}, signal), /move.*duration|move.*ends/i);
      await assert.rejects(exportVideo(source, { aspectRatio: '3:1', framing: timed }, () => {}, signal), /room to pan/i);
    }
  }
});

test('ratio exports fill the frame from the active picture, even when the requested ratio matches the padded source', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'framedrop-mattes-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'windowboxed.mp4');
  await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    "color=0x909090:s=192x80:r=8:d=3,drawbox=x=50:y=12:w=24:h=24:c=white:t=fill,pad=224:128:16:24:black,fade=t=in:d=0.35",
    '-c:v', 'libx264', source]);
  for (const ratio of ['9:16', '1:1', '16:9', '7:4']) {
    const output = await exportVideo(source, { aspectRatio: ratio }, () => {}, new AbortController().signal);
    const { stdout, stderr } = await exec('ffmpeg', ['-nostdin', '-hide_banner', '-ss', '1', '-i', output,
      '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], { encoding: 'buffer' });
    assert.match(stderr.toString(), new RegExp(`DAR ${ratio}\\b`));
    assert.ok(stdout.length && stdout.every(pixel => pixel > 125), `black padding remains in the ${ratio} export`);
  }
});

test('the exported camera holds steady through subject sway and a brief distant distraction', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'framedrop-steady-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'sway.mp4');
  await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    "color=0x505050:s=240x120:r=12:d=4,drawbox=114:90:4:12:0xaaaaaa:fill,drawbox=194:18:40:52:white:fill:enable='between(t,1.5,1.74)'",
    '-f', 'lavfi', '-i', 'color=white:s=20x28:r=12:d=4', '-filter_complex',
    "[0:v][1:v]overlay=x='106+8*sin(2*PI*t)':y=40", '-c:v', 'libx264', source]);
  const output = await exportVideo(source, { aspectRatio: '1:1' }, () => {}, new AbortController().signal);
  const { stdout } = await exec('ffmpeg', ['-nostdin', '-v', 'error', '-i', output,
    '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], { encoding: 'buffer' });
  assert.equal(stdout.length, 48 * 120 * 120);
  const reference = [];
  for (let frame = 0; frame < 48; frame++) {
    const row = (frame * 120 + 96) * 120;
    const x = stdout.subarray(row, row + 120).findIndex(value => value > 125);
    assert.notEqual(x, -1, `left the fixed reference behind on frame ${frame}`);
    reference.push(x);
  }
  assert.ok(Math.max(...reference) - Math.min(...reference) <= 2,
    `unnecessary pan of ${Math.max(...reference) - Math.min(...reference)}px in a 120px crop`);
});

test('rejects invalid edits rather than silently saving the original', () => {
  for (const aspectRatio of ['0:1', '16:0', 'x:y', '-1:1', 1, null]) {
    assert.throws(() => readEditOptions({ aspectRatio }), /ratio/i);
  }
  for (const clip of [null, { start: 5, end: 5 }, { start: -1, end: 1 }, { start: '1', end: 4 }]) {
    assert.throws(() => readEditOptions({ clip }), /time|clip/i);
  }
  assert.deepEqual(readEditOptions({ aspectRatio: '1920:1080', clip: { start: 0.5, end: 3 } }),
    { aspectRatio: '16:9', clip: { start: 0.5, end: 3 } });
});

test('downloaded square clip keeps a moving subject in frame, uses source time and retains matching audio', async t => {
  const dirs = [];
  const server = createServer({
    check() { return 'fixture'; },
    async download(_media, directory) {
      dirs.push(directory);
      const input = path.join(directory, 'tracking sample.mkv');
      await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x96:r=12:d=6',
        '-f', 'lavfi', '-i', 'color=white:s=24x24:r=12:d=6', '-f', 'lavfi', '-i',
        'aevalsrc=sin(2*PI*(if(lt(t\\,2)\\,300\\,900))*t):s=8000:d=6',
        '-filter_complex', "[0:v][1:v]overlay=x='8+min(max(t-2,0),2)*136':y=36[v]",
        '-map', '[v]', '-map', '2:a', '-c:v', 'libx264', '-c:a', 'pcm_s16le', input]);
      return input;
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/download`;
  const post = options => fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://youtu.be/abcdefghijk', ...options }) });
  assert.equal((await post({ clip: { start: 4, end: 2 } })).status, 400);
  const options = { aspectRatio: '1:1', clip: { start: 1.5, end: 4.5 } };
  const response = await post(options);
  assert.equal(response.status, 202);
  const { id } = await response.json();
  let job;
  for (let i = 0; i < 400; i++) {
    job = await (await fetch(`${base}/${id}`)).json();
    if (job.status !== 'downloading') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(job.status, 'ready', job.error || job.progress);
  assert.deepEqual(job.edits, options);
  const file = await fetch(`${base}/${id}/file`);
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-disposition'), /\.mp4/);
  const saved = path.join(dirs[0], 'received.mp4');
  await fs.writeFile(saved, Buffer.from(await file.arrayBuffer()));
  const decode = args => exec('ffmpeg', ['-nostdin', '-hide_banner', '-i', saved, ...args, 'pipe:1'],
    { encoding: 'buffer', maxBuffer: 2 * 1024 * 1024 });
  const { stdout: pixels, stderr } = await decode(['-map', '0:v:0', '-pix_fmt', 'gray', '-f', 'rawvideo']);
  assert.match(stderr.toString(), /96x96.*DAR 1:1/);
  assert.equal(pixels.length, 36 * 96 * 96, 'exactly three seconds at 12 fps');
  for (let i = 0; i < 36; i++) {
    const frame = pixels.subarray(i * 96 * 96, (i + 1) * 96 * 96);
    assert.ok(frame.filter(v => v > 200).length > 24 * 24 * 0.88, `subject lost in frame ${i}`);
  }
  const { stdout: audio } = await decode(['-map', '0:a:0', '-ar', '8000', '-ac', '1', '-f', 's16le']);
  for (const [seconds, hz] of [[0.1, 300], [0.8, 900]]) {
    let crossings = 0;
    for (let i = seconds * 8000; i < seconds * 8000 + 1600; i++) {
      if (audio.readInt16LE(2 * i) <= 0 && audio.readInt16LE(2 * i + 2) > 0) crossings++;
    }
    assert.ok(Math.abs(crossings * 5 - hz) < 15, 'audio must start at the requested source time');
  }
  const signal = new AbortController().signal;
  await assert.rejects(exportVideo(saved, { clip: { start: 0, end: 10 } }, () => {}, signal), /end.*duration|ends at/i);
  await assert.rejects(exportVideo(path.join(dirs[0], 'carousel.zip'), options, () => {}, signal), /single video/i);
});

test('full portrait and landscape exports follow either axis; trimming alone preserves a silent source', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'framedrop-formats-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  for (const [size, ratio, w, h, marker] of [
    ['256x144', '9:16', 72, 128, '220:58'], ['144x256', '16:9', 128, 72, '60:220']
  ]) {
    const source = path.join(dir, `${size}.mp4`);
    await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
      `color=s=${size}:d=2:r=8,drawbox=${marker}:24:24:white:fill`, '-c:v', 'libx264', source]);
    const output = await exportVideo(source, { aspectRatio: ratio }, () => {}, signal);
    const decode = video => exec('ffmpeg', ['-nostdin', '-hide_banner', '-i', video,
      '-map', '0:v:0', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], { encoding: 'buffer' });
    const { stdout, stderr } = await decode(output);
    assert.match(stderr.toString(), new RegExp(`DAR ${ratio}\\b`));
    assert.equal(stdout.length, w * h * 16, 'full two-second silent video');
    assert.ok(stdout.subarray(0, w * h).filter(v => v > 200).length >= 20 * 20, 'off-center detail retained after downsampling');
    if (ratio === '16:9') {
      const trimmed = await exportVideo(source, { clip: { start: 0.375, end: 1.125 } }, () => {}, signal);
      const decoded = await decode(trimmed);
      assert.match(decoded.stderr.toString(), /144x256/);
      assert.doesNotMatch(decoded.stderr.toString(), /: Audio:/);
      assert.equal(decoded.stdout.length, 144 * 256 * 6);
      const controller = new AbortController();
      await assert.rejects(exportVideo(source, { aspectRatio: '1:1' }, phase => {
        if (phase.startsWith('Exporting')) setImmediate(() => controller.abort(new Error('Cancelled during encoding')));
      }, controller.signal), /Cancelled during encoding/);
    }
  }
});
