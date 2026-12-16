'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { moments, renderVideo, inputHasAudio } = require('./media-preview');

test('keeps short videos intact and selects distinct, chronological replay peaks for long videos', () => {
  assert.deepEqual(moments(7.5), [{ start: 0, length: 7.5 }]);
  const heatmap = [
    { start_time: 2, end_time: 4, value: 0.2 }, { start_time: 22, end_time: 24, value: 0.8 },
    { start_time: 25, end_time: 26, value: 1 }, { start_time: 98, end_time: 100, value: 0.9 }
  ];
  assert.deepEqual(moments(100, heatmap).map(s => s.start), [21, 25, 60.5, 96]);
  assert.throws(() => moments(0), /known duration/);
});

test('the rendered loop actually contains footage from all four quarters, even without extractor duration', async t => {
  if (process.platform === 'win32') {
    process.env.PATH = `${path.join(__dirname, '.tools', 'bin')}${path.delimiter}${process.env.PATH}`;
  }
  try { await exec('ffmpeg', ['-version']); }
  catch (error) {
    if (error.code === 'ENOENT') return t.skip('FFmpeg is not installed');
    throw error;
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'framedrop-scenes-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const input = path.join(directory, 'four-colors.mp4');
  const output = path.join(directory, 'preview.mp4');
  const colors = ['red', 'lime', 'blue', 'yellow'];
  await exec('ffmpeg', ['-nostdin', '-loglevel', 'error',
    ...colors.flatMap(c => ['-f', 'lavfi', '-i', `color=c=${c}:s=64x48:r=8:d=10`]),
    '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0', '-c:v', 'libx264', input]);
  const chunks = [];
  const video = await renderVideo(input, null, null, new AbortController().signal, directory, chunk => chunks.push(chunk));
  assert.deepEqual(Buffer.concat(chunks), video, 'progressive output must match the complete four-scene loop');
  await fs.writeFile(output, video);
  const { stdout } = await exec('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', output,
    '-vf', 'fps=1/4,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { encoding: 'buffer' });
  const expected = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]].flat();
  assert.equal(stdout.length, expected.length, 'expected four distinct four-second scenes');
  expected.forEach((value, i) => assert.ok(Math.abs(stdout[i] - value) < 12, `wrong color at channel ${i}: ${stdout[i]}`));
});

test('preview audio follows the same four cuts for separate tracks and muxed input', async t => {
  if (process.platform === 'win32') {
    process.env.PATH = `${path.join(__dirname, '.tools', 'bin')}${path.delimiter}${process.env.PATH}`;
  }
  try { await exec('ffmpeg', ['-version']); }
  catch (error) {
    if (error.code === 'ENOENT') return t.skip('FFmpeg is not installed');
    throw error;
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'framedrop-audio-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const video = path.join(directory, 'video.mp4');
  const audio = path.join(directory, 'audio.wav');
  const muxed = path.join(directory, 'muxed.mkv');
  const frequencies = [440, 660, 880, 1100];
  await exec('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=64x48:r=8:d=40',
    '-c:v', 'libx264', video]);
  await exec('ffmpeg', ['-nostdin', '-loglevel', 'error',
    ...frequencies.flatMap(frequency => ['-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=8000:duration=10`]),
    '-filter_complex', '[0:a][1:a][2:a][3:a]concat=n=4:v=0:a=1', audio]);
  await exec('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', video, '-i', audio, '-c', 'copy', muxed]);
  assert.equal(await inputHasAudio(video, new AbortController().signal), false);
  assert.equal(await inputHasAudio(muxed, new AbortController().signal), true);
  for (const [input, separate] of [[video, audio], [muxed, undefined]]) {
    const data = await renderVideo(input, 40, null, new AbortController().signal, directory, undefined, separate);
    const output = path.join(directory, 'preview.mp4');
    await fs.writeFile(output, data);
    const { stdout } = await exec('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', output,
      '-map', '0:a:0', '-ar', '8000', '-ac', '1', '-f', 's16le', 'pipe:1'], { encoding: 'buffer' });
    assert.ok(stdout.length / 16000 >= 15.8 && stdout.length / 16000 < 16.3, 'audio should match the 16-second loop');
    frequencies.forEach((frequency, index) => {
      const start = (index * 4 + 2) * 8000;
      let crossings = 0;
      for (let sample = start; sample < start + 2000; sample++) {
        if (stdout.readInt16LE(sample * 2) <= 0 && stdout.readInt16LE((sample + 1) * 2) > 0) crossings++;
      }
      assert.ok(Math.abs(crossings * 4 - frequency) < 20, `quarter ${index + 1} must retain its matching audio`);
    });
  }
});

test('small audio ranges avoid a slow-stream timeout and preserve arbitrary byte seeking', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'framedrop-audio-ranges-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const total = 5 * 1024 * 1024;
  const ranges = [];
  const fakeCurl = () => { throw new Error('Expected asynchronous curl'); };
  fakeCurl[require('node:util').promisify.custom] = async (command, args) => {
    assert.equal(command, 'curl');
    const [start, requestedEnd] = args[args.indexOf('--range') + 1].split('-').map(Number);
    const end = Math.min(requestedEnd, total - 1);
    ranges.push([start, end]);
    if (end - start + 1 > 64 * 1024) {
      throw Object.assign(new Error('Audio transfer timed out'), { code: 28 });
    }
    const data = Buffer.alloc(end - start + 1);
    data.forEach((_, index) => { data[index] = (start + index) % 251; });
    await fs.writeFile(args[args.indexOf('--dump-header') + 1],
      `HTTP/1.1 206 Partial Content\r\nContent-Range: bytes ${start}-${end}/${total}\r\n\r\n`);
    return { stdout: data };
  };
  const context = vm.createContext({
    module: { exports: {} }, Buffer, AbortController, AbortSignal,
    require: name => name === 'node:child_process' ? { execFile: fakeCurl } : require(name)
  });
  vm.runInContext(await fs.readFile(require.resolve('./preview-input'), 'utf8'), context);
  const { withVideoInput } = context.module.exports;
  const signal = new AbortController().signal;
  await assert.rejects(withVideoInput('https://cdn.example/audio', [], directory, signal, () => {
    assert.fail('A timed-out initial range must not reach the renderer');
  }), error => error.cause?.code === 28);
  ranges.length = 0;
  await withVideoInput('https://cdn.example/audio', [], directory, signal, async input => {
    for (const [start, end] of [[0, 31], [65528, 65560], [total - 32, total - 1]]) {
      const response = await fetch(input, { headers: { Range: `bytes=${start}-${end}` } });
      assert.equal(response.status, 206);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.length, end - start + 1);
      bytes.forEach((value, index) => assert.equal(value, (start + index) % 251));
    }
  }, 64 * 1024);
  assert.ok(ranges.every(([start, end]) => end - start + 1 <= 64 * 1024));
});
