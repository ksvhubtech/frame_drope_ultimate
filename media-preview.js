'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const exec = require('node:util').promisify(execFile);
const { fetchRange, withVideoInput } = require('./preview-input');

const scale = "scale='min(iw,if(gte(iw,ih),1920,1080))':'min(ih,if(gte(iw,ih),1080,1920))':force_original_aspect_ratio=decrease:force_divisible_by=2";

function moments(duration, heatmap) {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('The preview needs a video with a known duration.');
  if (duration <= 16) return [{ start: 0, length: duration }];
  const quarter = duration / 4;
  return Array.from({ length: 4 }, (_, i) => {
    const from = i * quarter, to = from + quarter;
    let center = (from + to) / 2, best = 0;
    for (const point of Array.isArray(heatmap) ? heatmap : []) {
      const time = (point.start_time + point.end_time) / 2;
      if (time >= from && time < to && point.value > best) {
        center = time;
        best = point.value;
      }
    }
    return { start: Math.max(from, Math.min(to - 4, center - 2)), length: 4 };
  });
}

async function inputHasAudio(input, signal) {
  const { stderr } = await exec('ffmpeg', ['-nostdin', '-hide_banner',
    '-protocol_whitelist', input.startsWith('http:') ? 'http,tcp' : 'file',
    ...(input.startsWith('http:') ? ['-http_proxy', ''] : []),
    '-i', input, '-map', '0:v:0', '-frames:v', '0', '-an', '-f', 'null', '-'
  ], { windowsHide: true, signal, timeout: 30000, maxBuffer: 1024 * 1024 });
  return /^\s*Stream #\d+:\d+.*: Audio:/m.test(stderr);
}

async function renderVideo(input, duration, heatmap, signal, directory, onChunk, audioInput) {
  const inputOptions = input.startsWith('http:') ? ['-protocol_whitelist', 'http,tcp', '-http_proxy', '']
    : ['-protocol_whitelist', 'file'];
  const opts = { windowsHide: true, signal, timeout: 90000, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer' };
  if (!Number.isFinite(duration) || duration <= 0) {
    const { stderr } = await exec('ffmpeg', ['-nostdin', '-hide_banner', ...inputOptions,
      '-i', input, '-map', '0:v:0', '-frames:v', '1', '-an', '-f', 'null', '-'], opts);
    const clock = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(stderr.toString());
    if (clock) duration = +clock[1] * 3600 + +clock[2] * 60 + +clock[3];
  }
  const cuts = moments(duration, heatmap);
  // The concat demuxer opens later scenes on demand instead of seeking all four before frame one.
  async function sceneList(source, name) {
    const file = (source.startsWith('http:') ? source : `file:${source}`).replace(/'/g, "'\\''");
    const list = path.join(directory, name);
    await fs.writeFile(list, 'ffconcat version 1.0\n' + cuts.map(({ start, length }) =>
      `file '${file}'\ninpoint ${start.toFixed(3)}\noutpoint ${(start + length).toFixed(3)}\nduration ${length.toFixed(3)}\n`
    ).join(''));
    return list;
  }
  const list = await sceneList(input, 'scenes.ffconcat');
  const audioList = audioInput ? await sceneList(audioInput, 'audio.ffconcat') : null;
  const concatOptions = ['-protocol_whitelist', 'file,http,tcp', '-f', 'concat', '-safe', '0', '-segment_time_metadata', '1'];
  const encoding = exec('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-copyts',
    ...concatOptions,
    '-threads', '2', '-i', list,
    ...(audioList ? [...concatOptions, '-i', audioList] : []),
    '-map', '0:v:0', '-vf', `select=concatdec_select,setpts=PTS-STARTPTS,${scale}`,
    '-map', audioList ? '1:a:0' : '0:a:0?', '-af', 'aselect=concatdec_select,asetpts=PTS-STARTPTS',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '48000',
    '-fps_mode', 'vfr', '-sn', '-dn', '-threads', '2', '-c:v', 'libx264', '-preset', 'veryfast',
    '-tune', 'zerolatency', '-profile:v', 'high', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '350000',
    '-flush_packets', '1', '-f', 'mp4', 'pipe:1'
  ], { ...opts, env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' } });
  if (onChunk) encoding.child.stdout.on('data', onChunk);
  const { stdout } = await encoding;
  if (!stdout.length) throw new Error('The video did not contain any preview frames.');
  return stdout;
}

async function previewMedia({ platform, url, cookieFile }, engine, python, signal, onVideoChunk) {
  const instagram = platform === 'instagram';
  const cookieArgs = !instagram && cookieFile ? ['--cookies', cookieFile] : [];
  const command = instagram || engine === 'python' ? python : 'yt-dlp';
  const args = instagram ? [path.join(__dirname, 'instagram_download.py'), '--preview', url] : [
    ...(engine === 'python' ? ['-m', 'yt_dlp'] : []),
    '--ignore-config', '--no-playlist', '--no-warnings', '--socket-timeout', '12', '--extractor-retries', '0',
    ...(process.platform === 'win32' ? ['--compat-options', 'no-certifi'] : []),
    '--js-runtimes', `node:${process.execPath}`,
    '--extractor-args', 'youtube:player_client=mweb',
    ...cookieArgs,
    '-f', 'bv[protocol=https]+ba[protocol=https]/b[protocol=https]/bv*[protocol=https]',
    '-S', 'res:1080,hdr:sdr', '--simulate', '--print', '%(.{url,http_headers,is_live,duration,heatmap,acodec,requested_formats})j', '--', url
  ];
  let source;
  try {
    const { stdout } = await exec(command, args, { windowsHide: true, signal, timeout: 45000 });
    source = JSON.parse(stdout);
  } catch (error) {
    signal.throwIfAborted();
    const provider = instagram ? 'Instagram' : 'YouTube';
    const diagnostics = [
      Buffer.isBuffer(error.stderr) ? error.stderr.toString('utf8') : String(error.stderr || ''),
      String(error.message || '')
    ].join(' ');
    if (!instagram && /sign in to confirm|not a bot|po.?token|botguard|http error 403/i.test(diagnostics)) {
      throw new Error("YouTube blocked FrameDrop's server request with an anti-bot or access check. PO tokens provide playback tokens but do not clear separate bot or account-verification checks. Google sign-in to FrameDrop is not a YouTube sign-in. This video cannot be fetched from this server. Use YouTube's official download options where available, or upload a video file you own or have permission to use.");
    }
    throw new Error(error.killed ? `${provider} took too long to load the preview.`
      : `${provider} did not provide a preview. Check that the link is public and viewable without signing in.`);
  }
  if (source.is_live) throw new Error('Loop previews are not available for live streams.');

  // YouTube's googlevideo CDN can return HTTP 403 when its freshly-issued stream
  // URL is requested immediately. yt-dlp's own downloader waits about five seconds;
  // this preview path fetches with curl, so apply the same startup delay here.
  if (!instagram) {
    await new Promise(resolve => setTimeout(resolve, 5500));
    signal.throwIfAborted();
  }

  const tracks = source.requested_formats;
  const videoSource = tracks?.find(track => track.vcodec !== 'none') || source;
  const audioSource = tracks?.find(track => track.vcodec === 'none' && track.acodec !== 'none');
  const stream = URL.parse(videoSource.url);
  const hosts = instagram ? ['cdninstagram.com', 'fbcdn.net', 'instagram.com'] : ['googlevideo.com'];
  const audioStream = audioSource ? URL.parse(audioSource.url) : null;
  const trusted = value => value && value.protocol === 'https:' && !value.username && !value.password && !value.port &&
    hosts.some(host => value.hostname === host || value.hostname.endsWith(`.${host}`));
  if (!trusted(stream) || (audioSource && !trusted(audioStream))) {
    throw new Error('The platform did not return a supported preview stream.');
  }

  const streamHeaders = item => [
    ...Object.entries(item.http_headers || source.http_headers || {})
      .filter(([name, value]) => /^(user-agent|referer|origin)$/i.test(name) && typeof value === 'string' && !/[\\r\\n]/.test(value))
      .flatMap(([name, value]) => ['--header', `${name}: ${value}`]),
    ...(cookieFile ? ['--cookie', cookieFile] : [])
  ];
  const headers = streamHeaders(videoSource);
  const photo = source.format_id === 'photo';
  const duration = !photo && !source.carousel && Number.isFinite(source.duration) && source.duration > 0
    ? source.duration : undefined;
  let audio = !photo && Boolean(audioSource || (videoSource.acodec && videoSource.acodec !== 'none'));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'framedrop-preview-'));
  try {
    let data;
    if (photo) {
      const image = await fetchRange(stream.href, headers, directory, 0, 16 * 1024 * 1024, signal);
      if (image.data.length !== image.total) throw new Error('This photo exceeds the preview transfer limit.');
      const input = path.join(directory, 'photo');
      await fs.writeFile(input, image.data);
      ({ stdout: data } = await exec('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error',
        '-protocol_whitelist', 'file', '-i', input, '-map', '0:v:0', '-an', '-sn', '-dn',
        '-vf', scale, '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '2', '-f', 'image2pipe', 'pipe:1'
      ], { windowsHide: true, signal, timeout: 30000, maxBuffer: 24 * 1024 * 1024, encoding: 'buffer' }));
    } else {
      data = await withVideoInput(stream.href, headers, directory, signal, async (input, active) => {
        const render = async (audioInput, renderSignal) => {
          if (!audioSource && (!videoSource.acodec || videoSource.acodec === 'unknown')) {
            audio = await inputHasAudio(input, renderSignal);
          }
          return renderVideo(input, source.duration, source.heatmap, renderSignal, directory,
            onVideoChunk && (chunk => onVideoChunk(chunk, source.carousel === true, audio, duration)), audioInput);
        };
        if (!audioStream) return render(undefined, active);
        const audioDirectory = path.join(directory, 'audio');
        await fs.mkdir(audioDirectory);
        // Low-bitrate audio needs much smaller ranges to deliver the first frames promptly.
        return withVideoInput(audioStream.href, streamHeaders(audioSource), audioDirectory, active,
          (audioInput, audioSignal) => render(audioInput, audioSignal), 64 * 1024);
      });
    }
    if (!data.length) throw new Error('The platform returned an empty preview.');
    return { data, type: photo ? 'image/jpeg' : 'video/mp4', carousel: source.carousel === true, audio, duration };
  } catch (error) {
    signal.throwIfAborted();
    if (error.killed || error.name === 'TimeoutError' || error.name === 'AbortError') throw new Error('Preparing the preview took too long. Try again.');
    if (error.cmd) throw new Error('Could not decode the preview media. You can still try Download.');
    throw error;
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { previewMedia, renderVideo, moments, inputHasAudio };
