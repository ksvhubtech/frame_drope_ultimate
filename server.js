'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createInterface } = require('node:readline');
const { randomUUID, randomBytes, createHash, timingSafeEqual, createPublicKey, verify: verifySignature } = require('node:crypto');
const { previewMedia } = require('./media-preview');
const { readEditOptions, exportVideo, prepareEditorVideo } = require('./video-export');
const { createDraftStore, sendEditorVideo, clean: cleanEditor } = require('./editor-drafts');

if (process.platform === 'win32') {
  const localBin = path.join(__dirname, '.tools', 'bin');
  if (fs.existsSync(localBin)) process.env.PATH = `${localBin}${path.delimiter}${process.env.PATH}`;
}

const MAX_BODY = 8192;
const MAX_YOUTUBE_COOKIE_BYTES = 512 * 1024;
const RETENTION_MS = 60 * 60 * 1000;
const SESSION_COOKIE = 'fd_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const YOUTUBE_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com',
  'music.youtube.com', 'youtu.be', 'www.youtu.be'
]);
const bundledPython = path.join(__dirname, '.tools', 'cpython', 'tools', 'python.exe');
const python = process.platform === 'win32'
  ? (fs.existsSync(bundledPython) ? bundledPython : 'python') : 'python3';

function youtubeId(url) {
  if (url.hostname.endsWith('youtu.be')) return /^\/([\w-]+)\/?$/.exec(url.pathname)?.[1];
  if (url.pathname === '/watch') return url.searchParams.get('v');
  return /^\/(?:shorts|live|embed)\/([\w-]+)\/?$/.exec(url.pathname)?.[1];
}

function parseMediaLink(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (url.hostname === 'instagram.com' || url.hostname === 'www.instagram.com') {
      const share = /^\/share\/(?:(p|reels?)\/)?([A-Za-z0-9_-]{1,32})\/?$/.exec(url.pathname);
      if (share) return { platform: 'instagram', url: `https://www.instagram.com${url.pathname.replace(/\/?$/, '/')}` };
      const post = /^\/(?:[A-Za-z0-9._]{1,30}\/)?(p|reels?|tv)\/([A-Za-z0-9_-]{1,32})\/?$/.exec(url.pathname);
      if (!post) return null;
      const kind = post[1] === 'reels' ? 'reel' : post[1];
      return { platform: 'instagram', url: `https://www.instagram.com/${kind}/${post[2]}/` };
    }
    if (!YOUTUBE_HOSTS.has(url.hostname)) return null;
    const id = youtubeId(url);
    return id && /^[\w-]{11}$/.test(id) ? { platform: 'youtube', url: value } : null;
  } catch {
    return null;
  }
}

const exec = promisify(execFile);
function validateYoutubeCookies(content) {
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Choose a non-empty Netscape cookies.txt file.');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_YOUTUBE_COOKIE_BYTES) {
    throw new Error('The cookies.txt file is too large. Maximum size is 512 KB.');
  }

  let youtubeCookies = 0;
  let cookieRows = 0;
  for (const rawLine of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!rawLine || (rawLine.startsWith('#') && !rawLine.startsWith('#HttpOnly_'))) continue;
    const line = rawLine.startsWith('#HttpOnly_') ? rawLine.slice('#HttpOnly_'.length) : rawLine;
    const fields = line.split('\t');
    if (fields.length !== 7) throw new Error('The file is not a valid Netscape cookies.txt export.');
    const domain = fields[0].replace(/^\./, '').toLowerCase();
    const allowed = domain === 'youtube.com' || domain.endsWith('.youtube.com') ||
      domain === 'google.com' || domain.endsWith('.google.com') ||
      domain === 'googlevideo.com' || domain.endsWith('.googlevideo.com');
    if (!allowed) throw new Error('Only Google and YouTube cookies are accepted. Export cookies for YouTube only.');
    if (!/^(TRUE|FALSE)$/i.test(fields[1]) || !fields[2].startsWith('/') ||
        !/^(TRUE|FALSE)$/i.test(fields[3]) || !/^\d+$/.test(fields[4]) ||
        !/^[^\s\t]+$/.test(fields[5]) || /[\r\n\t]/.test(fields[6])) {
      throw new Error('The file contains an invalid cookie row. Export it again in Netscape cookies.txt format.');
    }
    cookieRows++;
    if (domain === 'youtube.com' || domain.endsWith('.youtube.com')) youtubeCookies++;
  }

  if (!cookieRows || !youtubeCookies) {
    throw new Error('No YouTube cookies were found. Export cookies from a signed-in YouTube session.');
  }
  return content.endsWith('\n') ? content : content + '\n';
}

async function previewCover(media, signal) {
  const opts = { windowsHide: true, signal, timeout: 6000, maxBuffer: 1024 * 1024, encoding: 'buffer' };
  const args = ['--disable', '--silent', '--show-error', '--fail', '--proto', '=https',
    '--proto-redir', '=https', '--max-time', '5', '--max-filesize', String(opts.maxBuffer)];
  try {
    let url = new URL(media.url);
    if (url.pathname.startsWith('/share/') && media.platform === 'instagram') {
      const { stdout } = await exec('curl', [...args, '--output', os.devNull, '--write-out', '%{redirect_url}', '--', url.href], opts);
      const target = parseMediaLink(stdout.toString());
      if (target?.platform !== 'instagram' || new URL(target.url).pathname.startsWith('/share/')) return null;
      url = new URL(target.url);
    }
    const cover = media.platform === 'youtube' ? `https://i.ytimg.com/vi/${youtubeId(url)}/hqdefault.jpg`
      : `https://www.instagram.com/p/${url.pathname.split('/').at(-2)}/media/?size=m`;
    const { stdout: data } = await exec('curl', [...args, '--location', '--max-redirs', '3', '--', cover], opts);
    if (data[0] === 255 && data[1] === 216 && data[2] === 255) return { type: 'image/jpeg', data };
    if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { type: 'image/png', data };
    if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return { type: 'image/webp', data };
    return null; // Some Instagram posts return a sign-in page rather than a public cover.
  } catch (error) {
    signal.throwIfAborted();
    if (error.code === 22) return null;
    throw new Error('The preview cover could not be loaded.');
  }
}

async function checkTools(platform) {
  const instagram = platform === 'instagram';
  const required = async (command, args, label) => {
    try { await exec(command, args, { windowsHide: true, timeout: 10000 }); }
    catch (error) { throw new Error(`Missing or unavailable: ${label}. See README.md. (${error.code ?? error.message})`); }
  };
  const extractor = async () => {
    if (instagram) {
      await required(python, ['-c', 'import PIL.ImageFile, yt_dlp.extractor.instagram'], 'Instagram tools (requirements-instagram.txt)');
      return 'python';
    }
    try {
      await exec(python, ['-c', 'from yt_dlp import YoutubeDL'], { windowsHide: true, timeout: 10000 });
      return 'python';
    } catch {
      await required('yt-dlp', ['--version'], 'yt-dlp');
      return 'cli';
    }
  };
  const [engine] = await Promise.all([extractor(), required('ffmpeg', ['-version'], 'FFmpeg')]);
  return engine;
}

async function stopDownloader(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const script = `$ErrorActionPreference = 'Stop'; $processes = @(Get-CimInstance Win32_Process); function Stop-Tree([int]$processId) { foreach ($item in $processes) { if ($item.ParentProcessId -eq $processId) { Stop-Tree $item.ProcessId } }; if (Get-Process -Id $processId -ErrorAction SilentlyContinue) { Stop-Process -Id $processId -Force } }; Stop-Tree ${child.pid}`;
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 30000 });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

function downloadMedia({ platform, url, cookieFile }, directory, onProgress, engine, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const instagram = platform === 'instagram';
    const cookieArgs = !instagram && cookieFile ? ['--cookies', cookieFile] : [];
    const args = instagram ? [path.join(__dirname, 'instagram_download.py'), url, directory]
      : engine === 'python' ? [path.join(__dirname, 'youtube_download.py'), url, directory, process.execPath, ...(cookieFile ? [cookieFile] : [])] : [
      '--ignore-config', '--no-playlist', '--no-warnings', '--concurrent-fragments', '4',
      '--progress', '--newline', '--progress-delta', '0.5',
      '--progress-template', 'download:FD_PROGRESS Downloading stream: %(progress._percent_str)s at %(progress._speed_str)s ETA %(progress._eta_str)s',
      '--print', 'before_dl:FD_DETAILS %(.{title})j',
      ...(process.platform === 'win32' ? ['--compat-options', 'no-certifi'] : []),
      '--js-runtimes', `node:${process.execPath}`,
      '--extractor-args', 'youtube:player_client=mweb',
      ...cookieArgs,
      '--no-simulate', '--windows-filenames',
      '-f', 'bestvideo+bestaudio/best',
      '-S', 'res,fps,hdr:12',
      '--merge-output-format', 'mkv',
      '-o', path.join(directory, '%(title).120B [%(id)s].%(ext)s'),
      '--print', 'after_move:%(filepath)j', '--', url
    ];
    const command = instagram || engine === 'python' ? python : 'yt-dlp';
    const child = spawn(command, args, { windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    let timedOut = false;
    let stopping;
    let stopError;
    const stop = () => {
      if (!stopping) stopping = stopDownloader(child).catch(error => {
        stopError = error;
        onProgress({ cancelError: `Could not stop the downloader: ${error.message}` });
      });
    };
    signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, 60 * 60 * 1000);
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      if (line.startsWith('FD_PROGRESS ')) onProgress(line.slice(12, 524));
      else if (line.startsWith('FD_DETAILS ')) {
        try { onProgress(JSON.parse(line.slice(11))); }
        catch (error) { onProgress({ warning: `Could not read downloader details: ${error.message}` }); }
      }
      else if (line.trim()) output = line;
    });
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-8192); });
    child.on('error', error => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      reject(new Error(`Could not start the downloader: ${error.message}`));
    });
    child.on('close', async code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      await stopping;
      if (stopError) return reject(new Error(`Could not stop all downloader processes: ${stopError.message}`));
      if (timedOut) return reject(new Error('Download timed out after one hour.'));
      if (signal.aborted) return reject(signal.reason);
      if (code !== 0) {
        const detail = errors.trim().split(/[\r\n]+/).pop()?.trim();
        return reject(new Error(detail || `Downloader exited with code ${code}.`));
      }
      let filename;
      try {
        filename = JSON.parse(output);
      } catch {
        return reject(new Error('The downloader did not report the final filename.'));
      }
      if (typeof filename !== 'string' || path.dirname(path.resolve(filename)) !== path.resolve(directory)) {
        return reject(new Error('The downloader did not return a valid output file.'));
      }
      resolve(path.resolve(filename));
    });
  });
}

function updateTransfer(state, update) {
  if (typeof update === 'string') {
    state.progress = update;
    state.progressAt = Date.now();
    const eta = /\bETA\s+(\d+):(\d{2})(?::(\d{2}))?\b/.exec(update);
    state.etaSeconds = !eta ? null : eta[3] ? +eta[1] * 3600 + +eta[2] * 60 + +eta[3] : +eta[1] * 60 + +eta[2];
  } else if (update && typeof update === 'object') {
    if (typeof update.title === 'string' && update.title.trim()) state.title = update.title.trim().slice(0, 256);
    if (typeof update.quality === 'string' && /^[0-9]{2,5}×[0-9]{2,5}(?: · [0-9]+(?:[.][0-9]+)? fps)?$/.test(update.quality)) {
      state.quality = update.quality;
    }
    if (Object.hasOwn(update, 'etaSeconds')) {
      state.etaSeconds = Number.isFinite(update.etaSeconds) && update.etaSeconds >= 0 ? update.etaSeconds : null;
      state.progressAt = Date.now();
    }
    if (update.cancelError || update.warning) {
      if (update.cancelError) state.cancelError = true;
      state.error = String(update.cancelError || update.warning);
      console.error(state.error);
    }
  }
}

function createServer({ check = checkTools, download = downloadMedia, preview = previewMedia, cover = previewCover } = {}) {
  const sessions = new Map();
  const engines = new Map();
  let googleJwksCache = null;

  function googleOAuthConfigured() {
    return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET &&
      process.env.GOOGLE_CALLBACK_URL);
  }

  function rotateSession(session, req, res) {
    sessions.delete(session.id);
    session.id = randomBytes(32).toString('hex');
    sessions.set(session.id, session);
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const secure = forwardedProto === 'https' || process.env.NODE_ENV === 'production' || Boolean(req.socket.encrypted);
    res.setHeader('Set-Cookie', SESSION_COOKIE + '=' + session.id +
      '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000) +
      (secure ? '; Secure' : ''));
    touchSession(session);
  }

  async function readSmallForm(req, limit = 8192) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new Error('Request is too large.');
      chunks.push(chunk);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  }

  function sameSecret(left, right) {
    const a = Buffer.from(String(left || ''));
    const b = Buffer.from(String(right || ''));
    return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
  }

  async function verifyGoogleIdToken(idToken, expectedNonce) {
    const parts = String(idToken || '').split('.');
    if (parts.length !== 3) throw new Error('Google returned a malformed identity token.');
    let header;
    let claims;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      throw new Error('Google returned an unreadable identity token.');
    }
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') {
      throw new Error('Google used an unsupported identity-token signature.');
    }

    async function loadGoogleKeys() {
      const discoveryResponse = await fetch('https://accounts.google.com/.well-known/openid-configuration');
      if (!discoveryResponse.ok) throw new Error('Could not load Google identity metadata.');
      const discovery = await discoveryResponse.json();
      if (discovery.issuer !== 'https://accounts.google.com' ||
          typeof discovery.jwks_uri !== 'string' ||
          !discovery.jwks_uri.startsWith('https://www.googleapis.com/')) {
        throw new Error('Google identity metadata is invalid.');
      }
      const keysResponse = await fetch(discovery.jwks_uri);
      if (!keysResponse.ok) throw new Error('Could not load Google signing keys.');
      const keySet = await keysResponse.json();
      if (!Array.isArray(keySet.keys)) throw new Error('Google signing keys are invalid.');
      const cacheControl = keysResponse.headers.get('cache-control') || '';
      const maxAge = Number(/(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl)?.[1] || 3600);
      googleJwksCache = {
        keys: keySet.keys,
        expiresAt: Date.now() + Math.min(Math.max(maxAge, 60), 21600) * 1000
      };
    }

    if (!googleJwksCache || googleJwksCache.expiresAt <= Date.now() ||
        !googleJwksCache.keys.some(key => key.kid === header.kid)) {
      await loadGoogleKeys();
    }
    const jwk = googleJwksCache.keys.find(key =>
      key.kid === header.kid && key.kty === 'RSA' && key.use === 'sig' && key.alg === 'RS256'
    );
    if (!jwk) throw new Error('Google signing key was not found.');
    const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
    const signedContent = Buffer.from(parts[0] + '.' + parts[1]);
    const signature = Buffer.from(parts[2], 'base64url');
    if (!verifySignature('RSA-SHA256', signedContent, publicKey, signature)) {
      throw new Error('Google identity-token signature is invalid.');
    }

    const audienceValid = claims.aud === process.env.GOOGLE_CLIENT_ID ||
      (Array.isArray(claims.aud) && claims.aud.includes(process.env.GOOGLE_CLIENT_ID));
    const issuerValid = ['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss);
    const issuedAt = Number(claims.iat) * 1000;
    const expiresAt = Number(claims.exp) * 1000;
    if (!issuerValid || !audienceValid ||
        (claims.azp && claims.azp !== process.env.GOOGLE_CLIENT_ID) ||
        !Number.isFinite(expiresAt) || expiresAt <= Date.now() ||
        !Number.isFinite(issuedAt) || issuedAt > Date.now() + 10 * 60 * 1000 ||
        claims.nonce !== expectedNonce ||
        !['true', true].includes(claims.email_verified) ||
        !claims.sub || !claims.email) {
      throw new Error('Google identity verification failed. Please try again.');
    }
    return claims;
  }

  async function verifyRecaptcha(token, hostname) {
    const siteKey = process.env.RECAPTCHA_SITE_KEY;
    const secret = process.env.RECAPTCHA_SECRET_KEY;
    if (!siteKey && !secret) return true;
    if (!siteKey || !secret || !token) return false;
    const body = new URLSearchParams({ secret, response: token });
    const response = await fetch('https://www.google.com/recaptcha/api/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result.success === true && (!result.hostname || result.hostname === hostname);
  }
  function createSession(id) {
    const session = {
      id,
      googleUser: undefined,
      oauth: undefined,
      jobs: new Map(),
      drafts: createDraftStore(RETENTION_MS),
      draftKey: (media, edits) => JSON.stringify([media.url, edits.aspectRatio, edits.clip || null]),
      busy: false,
      activePreviews: 0,
      youtubeCookies: undefined,
      youtubeConnectedAt: undefined,
      lastPreview: undefined,
      previewExpiry: undefined,
      cleanupTimer: undefined
    };
    sessions.set(id, session);
    return session;
  }

  async function clearYoutubeCookies(session) {
    session.youtubeCookies = undefined;
    session.youtubeConnectedAt = undefined;
  }

  async function withYoutubeCookies(session, media, action) {
    const cookieText = session.youtubeCookies;
    if (media.platform !== 'youtube' || !cookieText) return action();
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'framedrop-cookie-use-'));
    const file = path.join(directory, 'cookies.txt');
    const previous = media.cookieFile;
    try {
      await fsp.chmod(directory, 0o700);
      await fsp.writeFile(file, cookieText, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      media.cookieFile = file;
      return await action();
    } finally {
      media.cookieFile = previous;
      await fsp.rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  function touchSession(session) {
    clearTimeout(session.cleanupTimer);
    session.cleanupTimer = setTimeout(async () => {
      const active = session.busy || [...session.jobs.values()].some(job =>
        ['queued', 'downloading', 'cancelling'].includes(job.status)
      );
      if (active || session.drafts.size) {
        touchSession(session);
        return;
      }
      for (const id of session.jobs.keys()) removeJob(session, id);
      clearTimeout(session.previewExpiry);
      await session.drafts.clear();
      await clearYoutubeCookies(session);
      sessions.delete(session.id);
    }, SESSION_TTL_MS).unref();
  }

  function getSession(req, res) {
    const cookies = Object.fromEntries(String(req.headers.cookie || '').split(';')
      .map(part => part.trim()).filter(Boolean).map(part => {
        const index = part.indexOf('=');
        return index < 0 ? [part, ''] : [part.slice(0, index), part.slice(index + 1)];
      }));
    let id = /^[a-f0-9]{64}$/.test(cookies[SESSION_COOKIE] || '') ? cookies[SESSION_COOKIE] : null;
    let session = id ? sessions.get(id) : null;
    if (!session) {
      id = randomBytes(32).toString('hex');
      session = createSession(id);
    }
    touchSession(session);
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const secure = forwardedProto === 'https' || process.env.NODE_ENV === 'production' || Boolean(req.socket.encrypted);
    res.setHeader('Set-Cookie',
      SESSION_COOKIE + '=' + id + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
      Math.floor(SESSION_TTL_MS / 1000) + (secure ? '; Secure' : ''));
    return session;
  }

  async function engineFor(platform) {
    if (!engines.has(platform)) engines.set(platform, await check(platform));
    return engines.get(platform);
  }

  function removeJob(session, id) {
    const job = session.jobs.get(id);
    if (!job) return;
    session.jobs.delete(id);
    clearTimeout(job.cleanupTimer);
    fsp.rm(job.directory, { recursive: true, force: true }).catch(error => {
      console.error(`Failed to clean up download: ${error.message}`);
    });
  }

  function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  }

  function publicJob(id, job) {
    const active = ['queued', 'downloading', 'cancelling'].includes(job.status);
    const elapsed = (Date.now() - job.progressAt) / 1000;
    return { id, url: job.url, platform: job.platform, title: job.title, quality: job.quality, createdAt: job.createdAt,
      status: job.status, edits: job.edits, error: job.error, progress: active ? job.progress : undefined,
      etaSeconds: job.status === 'downloading' && elapsed < 10 && Number.isFinite(job.etaSeconds)
        ? Math.max(0, Math.ceil(job.etaSeconds - elapsed)) : null };
  }

  const server = http.createServer(async (req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      return json(res, 400, { error: 'Invalid request URL.' });
    }

    // Railway's health probe is intentionally independent of the public Host header.
    if (req.method === 'GET' && pathname === '/health') {
      return json(res, 200, { status: 'ok' });
    }

    const host = req.headers.host;
    let hostUrl;
    try {
      if (!host) throw new Error('Missing Host header.');
      hostUrl = new URL(`http://${host}`);
    } catch {
      return json(res, 400, { error: 'Invalid host.' });
    }

    const allowedHostnames = new Set([
      'localhost',
      '127.0.0.1',
      process.env.RAILWAY_PUBLIC_DOMAIN,
      process.env.RAILWAY_PRIVATE_DOMAIN
    ].filter(Boolean).map(value => {
      try { return new URL(`http://${value}`).hostname.toLowerCase(); }
      catch { return String(value).toLowerCase(); }
    }));

    if (!allowedHostnames.has(hostUrl.hostname.toLowerCase())) {
      return json(res, 403, { error: 'Invalid host.' });
    }

    const origin = req.headers.origin;
    if (origin) {
      try {
        const originUrl = new URL(origin);
        if (
          !['http:', 'https:'].includes(originUrl.protocol) ||
          originUrl.hostname.toLowerCase() !== hostUrl.hostname.toLowerCase() ||
          originUrl.host.toLowerCase() !== host.toLowerCase()
        ) {
          return json(res, 403, { error: 'Invalid origin.' });
        }
      } catch {
        return json(res, 403, { error: 'Invalid origin.' });
      }
    }

    // An unpredictable HttpOnly cookie isolates each browser's jobs, files, previews and drafts.
    const session = getSession(req, res);

    if (req.method === 'GET' && pathname === '/api/auth/me') {
      return json(res, 200, {
        enabled: googleOAuthConfigured(),
        recaptchaSiteKey: process.env.RECAPTCHA_SITE_KEY && process.env.RECAPTCHA_SECRET_KEY
          ? process.env.RECAPTCHA_SITE_KEY : null,
        user: session.googleUser ? {
          name: session.googleUser.name,
          email: session.googleUser.email,
          picture: session.googleUser.picture
        } : null
      });
    }

    if (req.method === 'POST' && pathname === '/auth/google') {
      if (!googleOAuthConfigured()) return json(res, 503, { error: 'Google Sign-In is not configured yet.' });
      try {
        const form = await readSmallForm(req);
        const captchaConfigured = Boolean(process.env.RECAPTCHA_SITE_KEY && process.env.RECAPTCHA_SECRET_KEY);
        if (captchaConfigured && !(await verifyRecaptcha(form.get('recaptchaToken'), hostUrl.hostname))) {
          return json(res, 403, { error: 'Complete the reCAPTCHA checkbox and try again.' });
        }
        const state = randomBytes(32).toString('hex');
        const nonce = randomBytes(32).toString('hex');
        const verifier = randomBytes(32).toString('base64url');
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        session.oauth = { state, nonce, verifier, createdAt: Date.now() };
        const authorization = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        authorization.search = new URLSearchParams({
          client_id: process.env.GOOGLE_CLIENT_ID,
          redirect_uri: process.env.GOOGLE_CALLBACK_URL,
          response_type: 'code',
          scope: 'openid email profile',
          state,
          nonce,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          prompt: 'select_account'
        }).toString();
        return json(res, 200, { url: authorization.toString() });
      } catch (error) {
        return json(res, 400, { error: error.message || 'Could not start Google Sign-In.' });
      }
    }

    if (req.method === 'GET' && pathname === '/auth/google/callback') {
      const query = new URL(req.url, 'https://localhost').searchParams;
      if (!googleOAuthConfigured() || query.has('error') || !query.get('code') ||
          !session.oauth || Date.now() - session.oauth.createdAt > 10 * 60 * 1000 ||
          !sameSecret(query.get('state'), session.oauth.state)) {
        session.oauth = undefined;
        res.writeHead(302, { Location: '/?auth_error=signin_failed', 'Cache-Control': 'no-store' }).end();
        return;
      }
      try {
        const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code: query.get('code'),
            client_id: process.env.GOOGLE_CLIENT_ID,
            client_secret: process.env.GOOGLE_CLIENT_SECRET,
            redirect_uri: process.env.GOOGLE_CALLBACK_URL,
            grant_type: 'authorization_code',
            code_verifier: session.oauth.verifier
          })
        });
        const tokens = await tokenResponse.json();
        if (!tokenResponse.ok || !tokens.id_token) throw new Error('Google did not return a valid identity token.');
        const claims = await verifyGoogleIdToken(tokens.id_token, session.oauth.nonce);
        session.googleUser = {
          sub: String(claims.sub),
          email: String(claims.email).slice(0, 254),
          name: String(claims.name || claims.given_name || 'Google user').slice(0, 100),
          picture: typeof claims.picture === 'string' && claims.picture.startsWith('https://')
            ? claims.picture.slice(0, 2048) : null
        };
        session.oauth = undefined;
        rotateSession(session, req, res);
        res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' }).end();
      } catch (error) {
        session.oauth = undefined;
        console.warn('Google sign-in failed:', error.message);
        res.writeHead(302, { Location: '/?auth_error=signin_failed', 'Cache-Control': 'no-store' }).end();
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/auth/logout') {
      session.googleUser = undefined;
      session.oauth = undefined;
      rotateSession(session, req, res);
      return json(res, 200, { signedOut: true });
    }

    if (req.method === 'GET' && pathname === '/api/youtube-auth') {
      return json(res, 200, {
        connected: Boolean(session.youtubeCookies),
        connectedAt: session.youtubeConnectedAt || null
      });
    }

    if (req.method === 'DELETE' && pathname === '/api/youtube-auth') {
      try {
        await clearYoutubeCookies(session);
        return json(res, 200, { connected: false });
      } catch (error) {
        console.error('Could not clear the private YouTube session:', error.message);
        return json(res, 500, { error: 'Could not disconnect YouTube on this device.' });
      }
    }

    if (req.method === 'POST' && pathname === '/api/youtube-auth') {
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        return json(res, 403, { error: 'Cross-site requests are not allowed.' });
      }
      const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'text/plain') return json(res, 415, { error: 'Upload a Netscape cookies.txt file as plain text.' });

      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_YOUTUBE_COOKIE_BYTES) return json(res, 413, { error: 'The cookies.txt file is too large. Maximum size is 512 KB.' });
        chunks.push(chunk);
      }

      let cookieText;
      try {
        cookieText = validateYoutubeCookies(Buffer.concat(chunks).toString('utf8'));
      } catch (error) {
        return json(res, 400, { error: error.message });
      }

      session.youtubeCookies = cookieText;
      session.youtubeConnectedAt = new Date().toISOString();
      return json(res, 200, { connected: true, connectedAt: session.youtubeConnectedAt });
    }

    if (req.method === 'GET' && pathname === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' https://www.google.com https://www.gstatic.com; connect-src 'self' https://www.google.com; media-src 'self' blob:; img-src 'self' blob: https://www.google.com https://www.gstatic.com; frame-src 'self' https://www.youtube-nocookie.com https://www.google.com https://recaptcha.google.com; base-uri 'none'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff'
      });
      return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
    }
    if (req.method === 'GET' && ['/style.css', '/app.js', '/keyframe-editor.js'].includes(pathname)) {
      res.writeHead(200, {
        'Content-Type': pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      });
      return fs.createReadStream(path.join(__dirname, pathname.slice(1))).pipe(res);
    }

    if (googleOAuthConfigured() && !session.googleUser && pathname.startsWith('/api/')) {
      return json(res, 401, { error: 'Sign in with Google to use FrameDrop.' });
    }
    const editorPath = /^\/api\/editor\/([0-9a-f-]{36})(\/video)?$/.exec(pathname);
    if (editorPath && req.method === 'DELETE' && !editorPath[2]) {
      await session.drafts.discard(editorPath[1]);
      return res.writeHead(204).end();
    }
    if (editorPath && req.method === 'GET' && editorPath[2]) {
      const lease = session.drafts.acquire(editorPath[1]);
      if (!lease) return json(res, 410, { error: 'The editor expired. Open it again.' });
      try { await sendEditorVideo(req, res, lease.draft.prepared.proxy); }
      catch (error) {
        if (!res.headersSent && !res.destroyed) json(res, 500, { error: 'Could not open the editor video.' });
        if (!['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET'].includes(error.code)) console.error(error);
      } finally { await lease.release(); }
      return;
    }
    if (req.method === 'POST' && ['/api/download', '/api/editor', '/api/preview', '/api/preview/cover'].includes(pathname)) {
      if (req.headers['content-type'] !== 'application/json') return json(res, 415, { error: 'Expected JSON.' });
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > MAX_BODY) return json(res, 413, { error: 'Request is too large.' });
      }
      let value;
      try { value = JSON.parse(body); } catch { return json(res, 400, { error: 'Invalid request.' }); }
      const media = parseMediaLink(value?.url);
      if (!media) return json(res, 400, { error: 'Enter a YouTube video link or a public Instagram post or Reel link.' });
      if (pathname === '/api/preview/cover') {
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        try {
          const image = await cover(media, controller.signal);
          if (res.destroyed) return;
          if (!image) return res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
          res.writeHead(200, { 'Content-Type': image.type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(image.data);
        } catch (error) {
          if (!res.destroyed) json(res, 502, { error: error.message });
        }
        return;
      }
      if (pathname === '/api/preview') {
        const key = media.platform === 'youtube' ? youtubeId(new URL(media.url)) : media.url;
        const headers = (type, carousel, audio, duration) => ({
          'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          ...(duration > 0 && Number.isFinite(duration) ? { 'X-Source-Duration': String(duration) } : {}),
          'X-Preview-Carousel': carousel ? '1' : '0', 'X-Preview-Audio': audio ? '1' : '0'
        });
        if (session.lastPreview?.key === key) {
          const { type, carousel, audio, duration, data } = session.lastPreview.result;
          return res.writeHead(200, { ...headers(type, carousel, audio, duration), 'Content-Length': data.length }).end(data);
        }
        if (session.activePreviews >= 1) return json(res, 429, { error: 'Your browser already has a preview loading. Try again shortly.' });
        session.activePreviews++;
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        try {
          const engine = await engineFor(media.platform);
          controller.signal.throwIfAborted();
          const result = await withYoutubeCookies(session, media, () => preview(media, engine, python, controller.signal, (chunk, carousel, audio, duration) => {
            if (res.destroyed) return;
            if (!res.headersSent) res.writeHead(200, headers('video/mp4', carousel, audio, duration));
            res.write(chunk);
          }));
          if (!res.destroyed) {
            session.lastPreview = { key, result };
            clearTimeout(session.previewExpiry);
            session.previewExpiry = setTimeout(() => { session.lastPreview = undefined; }, 120000).unref();
            if (res.headersSent) res.end();
            else res.writeHead(200, { ...headers(result.type, result.carousel, result.audio, result.duration), 'Content-Length': result.data.length }).end(result.data);
          }
        } catch (error) {
          if (!res.destroyed) {
            if (res.headersSent) res.destroy(error);
            else json(res, 502, { error: error.message });
          }
        } finally {
          session.activePreviews--;
        }
        return;
      }
      let edits;
      try { edits = readEditOptions(value); }
      catch (error) { return json(res, 400, { error: error.message }); }
      if (session.busy) return json(res, 409, { error: 'Your browser already has a download or editor task in progress. Please wait.' });
      if (pathname === '/api/editor') {
        if (!edits.aspectRatio || edits.framing) return json(res, 400, { error: 'Choose a ratio and optional clip before opening the editor.' });
        if (value.audioCodec !== undefined && !['aac', 'mp3'].includes(value.audioCodec)) return json(res, 400, { error: 'Unknown editor audio codec.' });
        if (session.drafts.size >= 3) return json(res, 429, { error: 'Close another video editor before opening this one.' });
        session.busy = true;
        const controller = new AbortController();
        res.once('close', () => { if (!res.writableEnded) controller.abort(); });
        const streaming = req.headers.accept === 'application/x-ndjson';
        const report = (stage, percent = null, etaSeconds = null) => {
          if (streaming && !res.destroyed) res.write(`${JSON.stringify({ stage, percent, etaSeconds })}\n`);
        };
        let directory, result;
        try {
          if (streaming) res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          const engine = await engineFor(media.platform);
          controller.signal.throwIfAborted();
          report('source');
          directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'framedrop-editor-'));
          const transfer = {};
          const file = await withYoutubeCookies(session, media, () => download(media, directory, update => {
            updateTransfer(transfer, update);
            const pct = /\b(\d+(?:\.\d+)?)%/.exec(transfer.progress || '');
            report('source', pct ? Math.min(100, Math.floor(+pct[1])) : null, transfer.etaSeconds);
          }, engine, controller.signal));
          controller.signal.throwIfAborted();
          report('inspect');
          const prepared = await prepareEditorVideo(file, edits, directory, controller.signal, (percent, eta) => report('encode', percent, eta), value.audioCodec);
          controller.signal.throwIfAborted();
          const id = session.drafts.add({ directory, file, prepared, key: session.draftKey(media, edits) });
          directory = undefined;
          result = { id, ...prepared.info };
        } catch (error) {
          result = { error: `Could not prepare the editor: ${error.message}` };
        } finally {
          if (directory) await cleanEditor(directory);
          session.busy = false;
        }
        if (!res.destroyed) {
          if (streaming) res.end(`${JSON.stringify(result)}\n`);
          else json(res, result.error ? 422 : 201, result);
        }
        return;
      }
      let lease;
      if (value.editorId !== undefined) {
        lease = session.drafts.acquire(value.editorId);
        if (!lease) return json(res, 410, { error: 'The editor expired. Close it and open it again.' });
        if (lease.draft.key !== session.draftKey(media, edits) || edits.framing?.mode !== 'keyframes') {
          await lease.release();
          return json(res, 409, { error: 'This editor belongs to a different source, ratio, clip or framing mode.' });
        }
      }
      session.busy = true;
      try {
        await engineFor(media.platform);
      } catch (error) {
        session.busy = false;
        await lease?.release();
        return json(res, 503, { error: error.message });
      }
      let directory;
      try { directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'video-download-')); }
      catch (error) { session.busy = false; await lease?.release(); return json(res, 500, { error: `Could not prepare download: ${error.message}` }); }
      const id = randomUUID();
      const job = { status: 'downloading', directory, url: media.url, platform: media.platform,
        edits: Object.keys(edits).length ? edits : undefined,
        title: media.platform === 'youtube' ? `YouTube · ${youtubeId(new URL(media.url))}` : `Instagram · ${new URL(media.url).pathname.split('/').at(-2)}`,
        createdAt: new Date().toISOString(), controller: new AbortController(),
        progress: media.platform === 'youtube' ? 'Finding the best available YouTube streams…' : 'Preparing Instagram download…' };
      session.jobs.set(id, job);
      json(res, 202, { id });
      let terminalStatus;
      try {
        const signal = job.controller.signal;
        signal.throwIfAborted();
        const onProgress = update => updateTransfer(job, update);
        const source = lease?.draft.file || await withYoutubeCookies(session, media, () => download(media, directory, onProgress, engines.get(media.platform), signal));
        signal.throwIfAborted();
        job.file = job.edits ? await exportVideo(source, job.edits, onProgress, signal, directory, lease?.draft.prepared) : source;
        if (job.edits && !lease) await fsp.unlink(source);
        job.controller.signal.throwIfAborted();
        const stat = await fsp.stat(job.file);
        job.controller.signal.throwIfAborted();
        if (!stat.isFile() || stat.size === 0) throw new Error('The downloaded file is empty or unavailable.');
        terminalStatus = 'ready';
      } catch (error) {
        const cancelled = job.controller.signal.aborted && !job.cancelError;
        if (!cancelled) engines.delete(media.platform);
        terminalStatus = cancelled ? 'cancelled' : 'error';
        job.error = cancelled ? undefined : media.platform === 'youtube' && /\b(?:read(?: operation)?|connect(?:ion)?) timed out\b/i.test(error.message)
          ? 'YouTube stopped sending data. Check your connection and try the download again in a few minutes.'
          : error.message || 'Download failed.';
      } finally {
        await lease?.release();
        if (terminalStatus !== 'ready') {
          try { await fsp.rm(directory, { recursive: true, force: true, maxRetries: 3 }); }
          catch (error) { job.error = `Could not clean up the partial download: ${error.message}`; console.error(job.error); }
        }
        job.status = terminalStatus;
        session.busy = false;
        job.cleanupTimer = setTimeout(() => removeJob(session, id), RETENTION_MS);
        job.cleanupTimer.unref();
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/download') {
      return json(res, 200, { videoEdits: true, manualFraming: true, keyframeEditor: true, editorProgress: true, jobs: [...session.jobs].reverse().map(([id, job]) => publicJob(id, job)) });
    }

    const match = pathname.match(/^\/api\/download\/([0-9a-f-]{36})(\/file)?$/);
    if (req.method === 'DELETE' && match && !match[2]) {
      const job = session.jobs.get(match[1]);
      if (!job) return json(res, 404, { error: 'Download not found or expired.' });
      if (!['queued', 'downloading', 'cancelling', 'cancelled'].includes(job.status)) {
        return json(res, 409, { error: 'This download has already finished.' });
      }
      if (job.status === 'queued' || job.status === 'downloading') {
        job.status = 'cancelling';
        job.controller.abort(new Error('Download cancelled.'));
      }
      return json(res, job.status === 'cancelled' ? 200 : 202, publicJob(match[1], job));
    }
    if (req.method === 'GET' && match) {
      const job = session.jobs.get(match[1]);
      if (!job) return json(res, 404, { error: 'Download not found or expired.' });
      if (!match[2]) return json(res, 200, publicJob(match[1], job));
      if (job.status !== 'ready') return json(res, 409, { error: 'The file is not ready.' });
      const filename = path.basename(job.file);
      try {
        const stat = await fsp.stat(job.file);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': stat.size,
          'Content-Disposition': `attachment; filename="download${path.extname(filename).replace(/[^.a-zA-Z0-9]/g, '')}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        const stream = fs.createReadStream(job.file);
        stream.on('error', error => { console.error(error); res.destroy(error); });
        stream.pipe(res);
      } catch (error) {
        return json(res, 500, { error: `Could not read the file: ${error.message}` });
      }
      return;
    }
    json(res, 404, { error: 'Not found.' });
  });
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
  const server = createServer();
  server.listen(port, '0.0.0.0', () => console.log(`FrameDrop running on port ${port}`));
}

module.exports = { createServer, parseMediaLink, stopDownloader };
