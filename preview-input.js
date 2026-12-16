'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const exec = require('node:util').promisify(require('node:child_process').execFile);

const BLOCK = 1024 * 1024;
const SMALL_FILE = 16 * BLOCK;

async function fetchRange(url, headers, directory, start, length, signal) {
  const headerFile = path.join(directory, `headers-${start}`);
  const limit = start === 0 ? SMALL_FILE : length;
  let data;
  try {
    ({ stdout: data } = await exec('curl', ['--disable', '--globoff', '--proto', '=https', '--proto-redir', '=https',
      '--location', '--max-redirs', '3', '--fail', '--silent', '--show-error', '--max-time', '25',
      '--range', `${start}-${start + length - 1}`, '--max-filesize', String(limit), '--dump-header', headerFile,
      ...headers, '--', url], { windowsHide: true, signal, timeout: 30000, maxBuffer: limit, encoding: 'buffer' }));
  } catch (error) {
    signal.throwIfAborted();
    if (error.code === 'ENOENT') throw new Error('Previews require curl on your PATH.');
    throw new Error('Could not fetch the preview media. Try again or use Download.', { cause: error });
  }
  const head = (await fs.readFile(headerFile, 'latin1')).trim().split(/\r?\n\r?\n/).at(-1);
  if (/^HTTP\/\S+ 200\b/.test(head) && start === 0 && data.length) return { data, total: data.length };
  const range = /^content-range:\s*bytes (\d+)-(\d+)\/(\d+)\s*$/im.exec(head);
  if (!/^HTTP\/\S+ 206\b/.test(head) || !range || +range[1] !== start ||
      !Number.isSafeInteger(+range[3]) || +range[2] !== Math.min(start + length, +range[3]) - 1 ||
      data.length !== +range[2] - start + 1 || !data.length) {
    throw new Error('The platform did not return a seekable preview stream.');
  }
  return { data, total: +range[3] };
}

// FFmpeg seeks in a local view of one trusted CDN file. curl supplies only the blocks it reads.
async function withVideoInput(url, headers, directory, signal, render, blockSize = BLOCK) {
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(120000)]);
  const blocks = new Map();
  let server;
  let readError;
  function block(index) {
    if (!blocks.has(index)) {
      if (blocks.size >= 64 * BLOCK / blockSize) throw new Error('This video exceeds the preview transfer limit.');
      blocks.set(index, fetchRange(url, headers, directory, index * blockSize, blockSize, active));
    }
    return blocks.get(index);
  }
  try {
    const first = await block(0);
    if (first.data.length === first.total) {
      const file = path.join(directory, 'media');
      await fs.writeFile(file, first.data);
      return await render(file, active);
    }
    const key = `/${randomUUID()}`;
    server = http.createServer(async (req, res) => {
      if (req.method !== 'GET' || req.url !== key) { res.writeHead(404).end(); return; }
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      const start = range ? Number(range[1]) : 0;
      const end = Math.min(range?.[2] ? Number(range[2]) : first.total - 1, first.total - 1);
      if ((req.headers.range && !range) || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${first.total}` }).end();
        return;
      }
      res.writeHead(range ? 206 : 200, {
        'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${first.total}` } : {})
      });
      async function* bytes() {
        for (let pos = start; pos <= end && !res.destroyed;) {
          try {
            const chunk = await block(Math.floor(pos / blockSize));
            if (chunk.total !== first.total) throw new Error('The preview source changed. Please retry.');
            const slice = chunk.data.subarray(pos % blockSize, Math.min(blockSize, pos % blockSize + end - pos + 1));
            yield slice;
            pos += slice.length;
          } catch (error) {
            if (!res.destroyed) readError = error;
            throw error;
          }
        }
      }
      try { await pipeline(Readable.from(bytes()), res); }
      catch (error) { if (!res.destroyed) res.destroy(error); }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const result = await render(`http://127.0.0.1:${server.address().port}${key}`, active);
    if (readError) throw readError;
    return result;
  } catch (error) {
    throw readError || error;
  } finally {
    stop.abort();
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await Promise.allSettled(blocks.values());
  }
}

module.exports = { fetchRange, withVideoInput };
