'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const validTime = n => Number.isFinite(n) && n >= 0 && n < 1e9;
const validPosition = n => Number.isInteger(n) && n >= 0 && n <= 100;

function readEditOptions({ aspectRatio, clip, framing }) {
  const edits = {};
  if (aspectRatio !== undefined) {
    if (typeof aspectRatio !== 'string' || !/^[1-9]\d{0,3}:[1-9]\d{0,3}$/.test(aspectRatio)) {
      throw new Error('Enter a ratio as two positive whole numbers, such as 4:5 (up to four digits each).');
    }
    const [w, h] = aspectRatio.split(':').map(Number);
    let a = w, b = h;
    while (b) [a, b] = [b, a % b];
    edits.aspectRatio = `${w / a}:${h / a}`;
  }
  if (clip !== undefined) {
    if (!clip || !validTime(clip.start) || !validTime(clip.end) || clip.end <= clip.start) {
      throw new Error('Enter valid clip times. End must be after start.');
    }
    edits.clip = { start: clip.start, end: clip.end };
  }
  if (framing !== undefined) {
    if (!edits.aspectRatio) throw new Error('Choose an output ratio before changing framing.');
    if (!framing || !['auto', 'center', 'timed', 'keyframes'].includes(framing.mode)) throw new Error('Unknown framing mode.');
    if (framing.mode === 'keyframes') {
      if (!Array.isArray(framing.points) || !framing.points.length || framing.points.length > 33) {
        throw new Error('Use between 1 and 33 focus keyframes.');
      }
      let previous = -1;
      const points = framing.points.map((point, i) => {
        if (!point || !validTime(point.time) || point.time !== Number(point.time.toFixed(3)) ||
            !validPosition(point.position) || (!i && point.time !== (clip?.start || 0)) ||
            point.time <= previous || (clip && point.time > clip.end)) {
          throw new Error(`Keyframe ${i + 1} needs a valid position and an ordered source time within the export.`);
        }
        previous = point.time;
        return { time: point.time, position: point.position };
      });
      edits.framing = { mode: 'keyframes', points };
    } else if (framing.mode === 'timed') {
      if (!validPosition(framing.startPosition)) throw new Error('Starting position must be a whole percentage from 0 to 100.');
      if (!Array.isArray(framing.moves) || !framing.moves.length || framing.moves.length > 32) {
        throw new Error('Timed framing needs between 1 and 32 moves.');
      }
      let earliest = clip?.start || 0;
      const moves = framing.moves.map((move, i) => {
        if (!move || !validTime(move.start) || !validTime(move.end) || move.start < earliest ||
          move.end <= move.start || (clip && move.end > clip.end) ||
          [move.start, move.end].some(n => n !== Number(n.toFixed(3)))) {
          throw new Error(`Move ${i + 1} needs an ordered, non-overlapping time range within the export, to millisecond precision.`);
        }
        if (!validPosition(move.position)) throw new Error(`Move ${i + 1}: position must be a whole percentage from 0 to 100.`);
        earliest = move.end;
        return { start: move.start, end: move.end, position: move.position };
      });
      edits.framing = { mode: 'timed', startPosition: framing.startPosition, moves };
    } else {
      if ('moves' in framing || 'startPosition' in framing) throw new Error('Only timed framing accepts a move schedule.');
      if (framing.mode === 'center') edits.framing = { mode: 'center' };
    }
  }
  return edits;
}

// Wait for close, including on cancellation: the job owns the file until FFmpeg releases it.
function ffmpeg(args, cwd, signal, consume) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Keep FFmpeg within the small Railway container memory budget. The output encoder
    // is also capped explicitly below so high-core hosts do not create a large thread pool.
    const child = spawn('ffmpeg', [
      '-nostdin', '-hide_banner', '-nostats',
      '-threads', '2', '-filter_threads', '1', '-filter_complex_threads', '1',
      ...args
    ], {
      cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    let diagnostics = '';
    let timedOut = false;
    const stop = () => child.kill('SIGKILL');
    const timeout = setTimeout(() => {
      timedOut = true;
      stop();
    }, 60 * 60 * 1000);
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', chunk => consume?.(chunk));
    child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-32768); });
    let startError;
    child.on('error', error => { startError = error; });
    child.once('close', (code, signalName) => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', stop);
      if (signal.aborted) return reject(signal.reason);
      if (startError) return reject(new Error(\`Could not run FFmpeg: \${startError.message}\`));
      if (timedOut) {
        console.error('FFmpeg export exceeded the one-hour execution limit.', diagnostics.trim().slice(-4000));
        return reject(new Error('Video export exceeded the one-hour execution limit.'));
      }
      if (signalName) {
        const detail = diagnostics.trim().split(/[\\r\\n]+/).filter(Boolean).at(-1);
        console.error('FFmpeg was terminated by a signal.', {
          signal: signalName,
          detail: detail || null,
          stderr: diagnostics.trim().slice(-4000) || null
        });
        if (signalName === 'SIGKILL') {
          return reject(new Error('FFmpeg was killed by the server (SIGKILL). The export may have exceeded the server memory limit. Try a shorter clip or a smaller source video.'));
        }
        return reject(new Error(\`FFmpeg was interrupted by \${signalName}.\${detail ? \` \${detail}\` : ''}\`));
      }
      if (code !== 0) {
        const detail = diagnostics.trim().split(/[\\r\\n]+/).filter(line => !line.startsWith('Conversion failed')).at(-1);
        console.error('FFmpeg export failed.', { code, detail: detail || null, stderr: diagnostics.trim().slice(-4000) || null });
        return reject(new Error(\`Video export failed: \${detail || \`FFmpeg exit \${code}\`}\`));
      }
      resolve(diagnostics);
    });
  });
}

const even = n => 2 * Math.floor(n / 2);
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
};

async function inspectVideo(file, signal) {
  const log = await ffmpeg(['-protocol_whitelist', 'file', '-i', file, '-map', '0:V:0',
    '-an', '-vf', 'showinfo=checksum=0', '-frames:v', '1', '-f', 'null', '-'], path.dirname(file), signal);
  // showinfo sees the actual decoded orientation (including phone rotation metadata).
  const size = /\bsar:(\d+)\/(\d+)\s+s:(\d+)x(\d+)/.exec(log);
  if (!size) throw new Error('Could not read the video dimensions.');
  const sar = +size[1] && +size[2] ? +size[1] / +size[2] : 1;
  const clock = /\bDuration:\s*(\d+):(\d+):([\d.]+)/.exec(log);
  return { width: even(+size[3] * Math.min(sar, 1)), height: even(+size[4] / Math.max(sar, 1)),
    audio: /^\s*Stream #\d+:\d+.*: Audio:/m.test(log),
    duration: clock ? Math.round((+clock[1] * 3600 + +clock[2] * 60 + +clock[3]) * 1000) / 1000 : null };
}

function framing(width, height, ratio) {
  const [a, b] = ratio.split(':').map(Number);
  const factor = Math.min(width / a, height / b);
  if (Math.min(a, b) * factor < 2) throw new Error('This ratio is too narrow for the source resolution.');
  const crop = [Math.min(width, 2 * Math.round(a * factor / 2)), Math.min(height, 2 * Math.round(b * factor / 2))];
  // Keep the full field of view, then downsample to an exact even-sized raster when one fits.
  const step = even(factor);
  return { crop, output: step ? [a * step, b * step] : crop };
}

async function activePicture(file, geometry, start, duration, signal) {
  const { width, height } = geometry;
  const observations = [];
  let samples = 0;
  const normalize = `scale=${width}:${height},cropdetect=limit=0.08:round=2:reset=1:skip=0`;
  async function measure(at, filters, frames) {
    const log = await ffmpeg(['-ss', String(at), '-protocol_whitelist', 'file', '-i', file, '-map', '0:V:0',
      '-an', '-vf', filters, '-frames:v', String(frames), '-f', 'null', '-'], path.dirname(file), signal);
    for (const match of log.matchAll(/\bx1:(-?\d+) x2:(-?\d+) y1:(-?\d+) y2:(-?\d+)/g)) {
      samples++;
      const [x, right, y, bottom] = match.slice(1).map(Number);
      // Fades, black title cards and isolated lights on a dark background aren't evidence of a matte.
      if (right < x || bottom < y || (right - x + 1) * (bottom - y + 1) < width * height * 0.18) continue;
      observations.push([x, width - 1 - right, y, height - 1 - bottom]);
      if (frames === 1) break;
    }
  }
  if (duration > 12) {
    // Bounded seeks: don't decode an entire long movie just to identify its picture boundaries.
    for (let i = 0; i < 7; i++) await measure(start + duration * (i + 0.5) / 7, normalize, 1);
  } else {
    const length = duration || 4;
    const count = clamp(Math.ceil(length * 2), 1, 7);
    await measure(start, `trim=duration=${length},fps=${count}/${length}:round=up,${normalize}`, count);
  }
  function borders(axis, size) {
    const tolerance = Math.max(2, size * 0.003);
    let best = [];
    for (const candidate of observations) {
      if (candidate[axis] < 2 || candidate[axis + 1] < 2) continue;
      const cluster = observations.filter(row => Math.abs(row[axis] - candidate[axis]) <= tolerance &&
        Math.abs(row[axis + 1] - candidate[axis + 1]) <= tolerance);
      if (cluster.length > best.length) best = cluster;
    }
    if (!best.length || best.length < Math.max(Math.min(3, samples), observations.length * 0.6)) return [0, 0];
    return [axis, axis + 1].map(i => 2 * Math.ceil(median(best.map(row => row[i])) / 2));
  }
  const [x, right] = borders(0, width), [y, bottom] = borders(2, height);
  return { x, y, width: width - x - right, height: height - y - bottom };
}

const GRID_W = 80, GRID_H = 48, FPS = 4;

function subjectPosition(frame, previous, horizontal, coverage, last) {
  const count = horizontal ? GRID_W : GRID_H;
  const scores = new Float64Array(count);
  let change = 0;
  for (let y = 1; y < GRID_H - 1; y++) {
    for (let x = 1; x < GRID_W - 1; x++) {
      const i = (y * GRID_W + x) * 3;
      let edges = 0, motion = 0;
      for (let c = i; c < i + 3; c++) {
        edges += Math.abs(frame[c + 3] - frame[c - 3]) + Math.abs(frame[c + GRID_W * 3] - frame[c - GRID_W * 3]);
        if (previous) motion += Math.abs(frame[c] - previous[c]);
      }
      change += motion;
      scores[horizontal ? x : y] += edges + 0.7 * motion;
    }
  }
  // Score a window, not the global centroid: two subjects at opposite edges shouldn't frame empty space.
  const cut = change / (GRID_W * GRID_H * 3) > 40;
  const half = Math.max(2, coverage * count / 2);
  let best = 0, target = last;
  for (let i = 0; i < count; i++) {
    let score = 0;
    for (let j = Math.max(0, Math.ceil(i - half)); j <= Math.min(count - 1, i + half); j++) {
      score += scores[j] * (1 - Math.abs(i - j) / half);
    }
    const center = (i + 0.5) / count;
    score *= 1 - 0.18 * Math.abs(center - (cut ? 0.5 : last));
    if (score > best) { best = score; target = center; }
  }
  return { center: target, cut };
}

function steadyPath(samples, coverage) {
  const path = [];
  const boundaries = [0];
  for (let i = 1; i < samples.length - 1; i++) {
    // Don't unlock the camera for a flash or a rapid sequence of one-sample cuts.
    if (samples[i].cut && !samples[i + 1].cut && !samples[i + 2]?.cut) boundaries.push(i);
  }
  boundaries.push(samples.length);
  let center;
  const safe = coverage * 0.20;
  for (let s = 0; s < boundaries.length - 1; s++) {
    const from = boundaries[s], to = boundaries[s + 1];
    const positions = [];
    for (let i = from; i < to; i++) {
      const radius = Math.min(2, i - from, to - 1 - i);
      let votes = samples.slice(i - radius, i + radius + 1).map(sample => sample.center);
      if (!radius && to - from >= 3) {
        // A one-sided median lags fast subjects at shot boundaries. Extend the adjacent trend instead.
        const step = i === from ? 1 : -1;
        const next = samples[i + step].center;
        votes = [samples[i].center, next, 2 * next - samples[i + 2 * step].center];
      }
      const target = median(votes);
      if (center === undefined || (i === from && Math.abs(target - center) > safe)) center = target;
      else {
        const delta = target - center;
        // Move only as far as necessary to bring the subject back inside the safe area.
        center += clamp(delta - clamp(delta, -safe, safe), -coverage * 0.45, coverage * 0.45);
      }
      center = clamp(center, coverage / 2, 1 - coverage / 2);
      positions.push(center);
    }
    for (let i = 0; i < positions.length; i++) {
      const before = positions[Math.max(0, i - 1)], after = positions[Math.min(positions.length - 1, i + 1)];
      path.push({ center: (before + 4 * positions[i] + after) / 6, cut: i === 0 });
    }
  }
  return path;
}

async function trackingFilter(inputArgs, dir, signal, geometry, crop, pictureFilters) {
  const { width, height } = geometry;
  const [w, h] = crop;
  if (width === w && height === h) return null;
  const horizontal = w / width < h / height;
  const axis = horizontal ? 'x' : 'y';
  const size = horizontal ? width : height, span = horizontal ? w : h;
  const framesize = GRID_W * GRID_H * 3;
  const samples = [];
  let previous, lastCenter = 0.5, pending = Buffer.alloc(0);
  await ffmpeg(['-v', 'error', ...inputArgs, '-map', '0:V:0', '-an',
    '-vf', [`fps=${FPS}:start_time=0:round=up`, ...pictureFilters, `scale=${GRID_W}:${GRID_H}:flags=area`].join(','),
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], dir, signal, chunk => {
    const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let i = 0;
    for (; i + framesize <= bytes.length; i += framesize) {
      const frame = bytes.subarray(i, i + framesize);
      const sample = subjectPosition(frame, previous, horizontal, span / size, lastCenter);
      samples.push(sample);
      previous = frame;
      lastCenter = sample.center;
    }
    pending = bytes.subarray(i);
  });
  if (!samples.length) throw new Error('No video frames in this range. Choose a longer clip.');
  const commands = [];
  let firstOffset, lastOffset;
  steadyPath(samples, span / size).forEach(({ center, cut }, i) => {
    const offset = even(clamp(center * size - span / 2, 0, size - span));
    if (i === 0) firstOffset = offset;
    else if (offset !== lastOffset) {
      const start = (cut ? i : i - 1) / FPS;
      const value = cut ? offset : `${lastOffset}+(${offset - lastOffset})*clip((t-${start})*${FPS},0,1)`;
      commands.push(`${start} crop@subject ${axis} '${value}';`);
    }
    lastOffset = offset;
  });
  if (commands.length) await fs.writeFile(path.join(dir, 'framing.cmd'), commands.join('\n'));
  return `${commands.length ? 'sendcmd=f=framing.cmd,' : ''}crop@subject=${w}:${h}:` +
    `${horizontal ? firstOffset : '(iw-ow)/2'}:${horizontal ? '(ih-oh)/2' : firstOffset}`;
}

async function manualCrop(dir, picture, [w, h], framing, sourceStart) {
  if (framing.mode === 'center') return `crop=${w}:${h}:(iw-ow)/2:(ih-oh)/2`;
  const horizontal = w < picture.width;
  const travel = horizontal ? picture.width - w : picture.height - h;
  if (!travel) throw new Error('No room to pan: the picture already fills this ratio. Choose Center or a different ratio.');
  const offset = percent => even(travel * percent / 100);
  const points = framing.points;
  const first = offset(points ? points[0].position : framing.startPosition);
  let from = first;
  const axis = horizontal ? 'x' : 'y';
  const moves = points ? points.slice(1).map((p, i) => ({ start: points[i].time, end: p.time, position: p.position })) : framing.moves;
  const crop = `crop@manual=${w}:${h}:${horizontal ? first : '(iw-ow)/2'}:${horizontal ? '(ih-oh)/2' : first}`;
  if (!moves.length) return crop;
  const commands = moves.map(({ start, end, position }) => {
    const time = (start - sourceStart).toFixed(6);
    const to = offset(position);
    // The clipped cosine eases between the two positions, then remains exactly at the destination.
    const expression = `${from}+(${to - from})*(1-cos(PI*clip((t-${time})/${(end - start).toFixed(3)},0,1)))/2`;
    from = to;
    return `${time} crop@manual ${axis} '${expression}';`;
  });
  await fs.writeFile(path.join(dir, 'framing.cmd'), commands.join('\n'));
  return `sendcmd=f=framing.cmd,${crop}`;
}

function requireVideo(file) {
  if (!/\.(?:mp4|m4v|mkv|webm|mov|flv|avi|3gp|ts)$/i.test(file)) {
    throw new Error('These options require a single video. For photos and carousels, choose Original and Full video.');
  }
}

function checkGeometry(geometry, clip) {
  if (geometry.width < 2 || geometry.height < 2) throw new Error('The source dimensions are too small to export.');
  if (clip && !geometry.duration) throw new Error('Cannot trim a source without a known duration.');
  if (clip && (clip.start >= geometry.duration || clip.end > geometry.duration)) {
    throw new Error(`The source ends at ${geometry.duration}s. Choose a clip within its duration.`);
  }
}

function sourceArgs(file, clip) {
  return ['-protocol_whitelist', 'file', ...(clip ? ['-ss', String(clip.start), '-t', String(clip.end - clip.start)] : []), '-i', file];
}

function pictureFilters(geometry, picture) {
  const filters = [`scale=${geometry.width}:${geometry.height}`, 'setsar=1'];
  if (picture && (picture.width !== geometry.width || picture.height !== geometry.height)) {
    filters.push(`crop=${picture.width}:${picture.height}:${picture.x}:${picture.y}`);
  }
  return filters;
}

function encodingProgress(duration, report) {
  const started = performance.now();
  let remainder = '';
  return chunk => {
    const lines = (remainder + chunk).split('\n');
    remainder = lines.pop();
    for (const line of lines) {
      const time = /^out_time_us=(\d+)/.exec(line);
      if (!time || !duration) continue;
      const seconds = +time[1] / 1e6;
      const elapsed = (performance.now() - started) / 1000;
      const eta = seconds > 0 ? Math.ceil(elapsed * Math.max(0, duration - seconds) / seconds) : null;
      // FFmpeg still has to finish writing the MP4 after the last frame.
      report(Math.min(99, Math.floor(100 * seconds / duration)), eta);
    }
  };
}

async function prepareEditorVideo(file, { aspectRatio, clip }, directory, signal, progress, audioCodec = 'aac') {
  requireVideo(file);
  const geometry = await inspectVideo(file, signal);
  checkGeometry(geometry, clip);
  if (!geometry.duration) throw new Error('The video editor requires a source with a known duration.');
  const start = clip?.start || 0, end = clip?.end ?? geometry.duration;
  const picture = await activePicture(file, geometry, start, end - start, signal);
  const { crop } = framing(picture.width, picture.height, aspectRatio);
  if (crop[0] === picture.width && crop[1] === picture.height) throw new Error('No room to pan at this ratio. Choose Center or a different aspect ratio.');
  const work = await fs.mkdtemp(path.join(directory, 'editor-'));
  const proxy = path.join(work, 'preview.mp4');
  const filters = [...pictureFilters(geometry, picture),
    "scale='min(iw,720)':'min(ih,720)':force_original_aspect_ratio=decrease:force_divisible_by=2", 'setsar=1'];
  progress(0, null);
  await ffmpeg(['-v', 'error', ...sourceArgs(file, clip), '-map', '0:V:0', '-map', '0:a:0?', '-map_chapters', '-1',
    '-vf', filters.join(','), '-fps_mode', 'vfr', '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast',
    '-crf', '25', '-pix_fmt', 'yuv420p', '-force_key_frames', 'expr:gte(t,n_forced*1)',
    '-c:a', audioCodec === 'mp3' ? 'libmp3lame' : 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k',
    '-af', 'apad', '-shortest', '-movflags', '+faststart',
    '-abort_on', 'empty_output_stream', '-progress', 'pipe:1', proxy], work, signal, encodingProgress(end - start, progress));
  return { geometry, picture, proxy, info: { start, end, width: picture.width, height: picture.height, crop, audio: geometry.audio, audioCodec } };
}

async function exportVideo(file, { aspectRatio, clip, framing: camera }, progress, signal, directory = path.dirname(file), prepared) {
  requireVideo(file);
  progress('Checking source video…');
  const geometry = prepared?.geometry || await inspectVideo(file, signal);
  checkGeometry(geometry, clip);
  const lastTime = camera?.points?.at(-1).time ?? camera?.moves?.at(-1).end;
  if (lastTime !== undefined && (!geometry.duration || lastTime > geometry.duration)) {
    throw new Error('Move times must fit within the source video duration.');
  }
  const dir = await fs.mkdtemp(path.join(directory, 'export-'));
  const length = clip ? clip.end - clip.start : geometry.duration;
  const inputArgs = sourceArgs(file, clip);
  let filters = pictureFilters(geometry);
  if (aspectRatio) {
    progress('Checking picture borders…');
    const picture = prepared?.picture || await activePicture(file, geometry, clip?.start || 0, length, signal);
    filters = pictureFilters(geometry, picture);
    const { crop, output } = framing(picture.width, picture.height, aspectRatio);
    if (camera) {
      filters.push(await manualCrop(dir, picture, crop, camera, clip?.start || 0));
    } else {
      progress('Finding the subject…');
      const tracking = await trackingFilter(inputArgs, dir, signal, picture, crop, filters);
      if (tracking) filters.push(tracking);
    }
    if (output[0] !== crop[0] || output[1] !== crop[1]) filters.push(`scale=${output[0]}:${output[1]}`);
    filters.push(`setdar=${aspectRatio.replace(':', '/')}:max=65535`);
  }
  const output = path.join(dir, `${path.parse(file).name} [${[aspectRatio?.replace(':', 'x'), camera?.mode,
    clip && `${clip.start}-${clip.end}s`].filter(Boolean).join(' ')}].mp4`);
  progress('Exporting MP4…');
  let percent = -1;
  await ffmpeg(['-v', 'error', ...inputArgs, '-map', '0:V:0', '-map', '0:a:0?', '-map_chapters', '-1',
    '-vf', filters.join(','), '-fps_mode', 'vfr', '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-crf', '18',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart',
    '-abort_on', 'empty_output_stream', '-progress', 'pipe:1', output], dir, signal, encodingProgress(length, next => {
    if (next > percent) { percent = next; progress(`Exporting MP4: ${next}%`); }
  }));
  signal.throwIfAborted();
  await fs.rm(path.join(dir, 'framing.cmd'), { force: true });
  return output;
}

module.exports = { readEditOptions, exportVideo, prepareEditorVideo };
