'use strict';

const fs = require('node:fs/promises');
const { pipeline } = require('node:stream/promises');
const { randomUUID } = require('node:crypto');

async function clean(directory) {
  try { await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }); }
  catch (error) { console.error(`Could not clean the editor workspace: ${error.message}`); }
}

function createDraftStore(lifetime) {
  const drafts = new Map();
  async function discard(id) {
    const draft = drafts.get(id);
    if (!draft) return;
    drafts.delete(id);
    clearTimeout(draft.timer);
    draft.retired = true;
    if (!draft.users) await clean(draft.directory);
  }
  function refresh(id, draft) {
    clearTimeout(draft.timer);
    draft.timer = setTimeout(() => discard(id), lifetime).unref();
  }
  return {
    get size() { return drafts.size; },
    add(data) {
      const id = randomUUID(), draft = { ...data, users: 0 };
      drafts.set(id, draft);
      refresh(id, draft);
      return id;
    },
    acquire(id) {
      const draft = drafts.get(id);
      if (!draft) return null;
      refresh(id, draft);
      draft.users++;
      return { draft, async release() {
        if (--draft.users === 0 && draft.retired) await clean(draft.directory);
      } };
    },
    discard,
    async clear() {
      await Promise.all([...drafts.keys()].map(discard));
    }
  };
}

async function sendEditorVideo(req, res, file) {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    let start = 0, end = size - 1;
    const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
    if (req.headers.range !== undefined) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      if (range && (range[1] || range[2])) {
        start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        end = range[1] && range[2] ? Math.min(end, Number(range[2])) : end;
      } else start = size;
      if (start > end || start >= size) return res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` }).end();
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    res.writeHead(req.headers.range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
    await pipeline(handle.createReadStream({ start, end, autoClose: true }), res);
  } finally { await handle.close(); }
}

module.exports = { createDraftStore, sendEditorVideo, clean };
