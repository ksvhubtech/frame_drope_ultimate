'use strict';

async function readEditorPreparation(response, onProgress) {
  if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== 'application/x-ndjson') {
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not open the editor.');
    return result;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '', result;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (!result || pending.trim()) throw new Error('Editor preparation was interrupted. Open the editor to retry.');
        return result;
      }
      const lines = (pending + value).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.error) throw new Error(event.error);
        if (event.id) result = event;
        else onProgress(event);
      }
    }
  } finally { reader.releaseLock(); }
}

function createKeyframeEditor(changed, clockLabel, sourceTime, estimatedTime) {
  const el = name => document.querySelector(`#editor-${name}`);
  const video = el('video'), stage = el('stage'), overlay = el('overlay');
  const timeline = el('time'), focus = el('focus'), markers = el('markers');
  const open = el('open'), close = el('close'), status = el('status');
  const add = el('add'), remove = el('remove'), jump = el('jump'), play = el('play');
  const sound = el('sound');
  const canPlayAudio = codec => video.canPlayType(`audio/mp4; codecs="${codec === 'mp3' ? 'mp3' : 'mp4a.40.2'}"`);
  const progress = el('progress'), meter = el('meter'), estimate = el('estimate');
  const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
  const ms = time => Math.round(time * 1000) / 1000;
  let config, signature, request, draft, ready = false, locked = false;
  let keys = [], time = 0, grab = null, animation, staleEta;

  function hideProgress() {
    clearTimeout(staleEta);
    progress.hidden = true;
  }
  function showProgress({ stage, percent, etaSeconds }) {
    const label = {
      queued: 'Waiting for an available processing slot',
      source: '1 of 2 · Fetching source',
      inspect: '2 of 2 · Checking footage',
      encode: '2 of 2 · Preparing edit copy'
    }[stage];
    if (!label) throw new Error('Unrecognized editor preparation stage.');
    if (status.textContent !== label) status.textContent = label;
    progress.hidden = false;
    meter.hidden = !Number.isFinite(percent);
    if (!meter.hidden) meter.value = percent;
    const prefix = meter.hidden ? '' : `${percent}% · `;
    estimate.textContent = prefix + estimatedTime(etaSeconds, 'Finishing…');
    clearTimeout(staleEta);
    if (Number.isFinite(etaSeconds)) {
      staleEta = setTimeout(() => { estimate.textContent = prefix + estimatedTime(null); }, 10000);
    }
  }

  function positionAt(t, value = p => p) {
    const i = keys.findIndex(p => p.time > t);
    if (i < 0) return value(keys.at(-1).position);
    if (!i) return value(keys[0].position);
    const a = keys[i - 1], b = keys[i];
    const fraction = (1 - Math.cos(Math.PI * (t - a.time) / (b.time - a.time))) / 2;
    return value(a.position) + (value(b.position) - value(a.position)) * fraction;
  }

  function cropAt(t) {
    const { width, height, crop: [w, h] } = draft;
    const horizontal = w < width, travel = horizontal ? width - w : height - h;
    // FFmpeg uses even source-pixel offsets at the endpoints and eases between them.
    const offset = 2 * Math.floor(Math.round(positionAt(t, p => 2 * Math.floor(travel * p / 200))) / 2);
    return { x: horizontal ? offset : 0, y: horizontal ? 0 : offset, w, h, travel, horizontal };
  }

  function draw() {
    if (!ready) return;
    const { width: W, height: H } = draft;
    const { x, y, w, h } = cropAt(time);
    el('shade').setAttribute('d', `M0 0H${W}V${H}H0Z M${x} ${y}h${w}v${h}h${-w}Z`);
    const frame = el('frame');
    for (const [k, v] of Object.entries({ x, y, width: w, height: h })) frame.setAttribute(k, v);
    const pos = Math.round(positionAt(time));
    focus.value = String(pos);
    el('focus-value').textContent = `${pos}%`;
    timeline.value = String(time);
    timeline.setAttribute('aria-valuetext', clockLabel(time));
    el('clock').textContent = `${clockLabel(time)} / ${clockLabel(draft.end)}`;
    if (document.activeElement !== jump) jump.value = clockLabel(time);
    const index = keys.findIndex(p => p.time === time);
    [...markers.children].forEach((btn, i) => btn.setAttribute('aria-current', String(i === index)));
    el('count').textContent = index < 0 ? `${keys.length} keyframe${keys.length === 1 ? '' : 's'}` : `Keyframe ${index + 1} of ${keys.length}`;
    remove.disabled = index <= 0;
    add.disabled = index >= 0 || keys.length >= 33;
  }

  function seek(t) {
    if (!ready || locked) return;
    video.pause();
    time = ms(clamp(t, draft.start, draft.end));
    video.currentTime = Math.min(video.duration, Math.max(0, time - draft.start));
    draw();
  }

  function renderMarkers() {
    markers.replaceChildren(...keys.map(point => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.style.left = `${100 * (point.time - draft.start) / (draft.end - draft.start)}%`;
      btn.title = `Keyframe at ${clockLabel(point.time)} · ${point.position}%`;
      btn.setAttribute('aria-label', btn.title);
      btn.addEventListener('click', () => seek(point.time));
      return btn;
    }));
    draw();
  }

  function savePoint(position) {
    if (!ready || locked) return;
    video.pause();
    const at = keys.find(p => p.time === time);
    if (at) at.position = position;
    else {
      if (keys.length >= 33) { status.textContent = 'Up to 33 keyframes fit in one export. Delete a keyframe before adding another.'; return; }
      keys.push({ time, position });
      keys.sort((a, b) => a.time - b.time);
    }
    renderMarkers();
    changed();
  }

  function pointerCoordinate(e, crop) {
    const box = overlay.getBoundingClientRect();
    return crop.horizontal ? (e.clientX - box.left) * draft.width / box.width : (e.clientY - box.top) * draft.height / box.height;
  }
  function place(e) {
    if (!grab || e.pointerId !== grab.id || !ready || locked) return;
    const c = cropAt(time);
    savePoint(clamp(Math.round(100 * (pointerCoordinate(e, c) - grab.offset) / c.travel), 0, 100));
  }
  overlay.addEventListener('pointerdown', e => {
    if (!ready || locked || e.button !== 0 || grab) return;
    video.pause();
    const c = cropAt(time), coord = pointerCoordinate(e, c);
    const edge = c.horizontal ? c.x : c.y, span = c.horizontal ? c.w : c.h;
    const inside = coord >= edge && coord <= edge + span;
    grab = { id: e.pointerId, offset: inside ? coord - c.travel * positionAt(time) / 100 : span / 2 };
    overlay.setPointerCapture(e.pointerId);
    if (!inside) place(e);
  });
  overlay.addEventListener('pointermove', place);
  overlay.addEventListener('lostpointercapture', () => { grab = null; });
  focus.addEventListener('input', () => savePoint(Number(focus.value)));
  timeline.addEventListener('input', () => seek(Number(timeline.value)));
  timeline.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    seek(time + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : 0.1));
  });
  function jumpToTime() {
    if (!ready) return;
    const value = sourceTime(jump.value);
    if (!Number.isFinite(value) || value < draft.start || value > draft.end) {
      status.textContent = `Enter a source time from ${clockLabel(draft.start)} to ${clockLabel(draft.end)}.`;
      return;
    }
    status.textContent = '';
    seek(value);
  }
  jump.addEventListener('change', jumpToTime);
  jump.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); jumpToTime(); } });
  add.addEventListener('click', () => savePoint(Math.round(positionAt(time))));
  remove.addEventListener('click', () => {
    if (!ready || locked) return;
    const i = keys.findIndex(p => p.time === time);
    if (i <= 0) return;
    keys.splice(i, 1);
    renderMarkers();
    changed();
  });

  function tick() {
    if (!ready || video.paused) return;
    time = ms(clamp(draft.start + video.currentTime, draft.start, draft.end));
    draw();
    animation = requestAnimationFrame(tick);
  }
  video.addEventListener('play', () => { play.textContent = 'Pause'; tick(); });
  video.addEventListener('pause', () => { play.textContent = 'Play'; if (animation) cancelAnimationFrame(animation); });
  video.addEventListener('ended', () => { if (ready) { time = draft.end; draw(); } });
  function showSound() {
    sound.disabled = !draft?.audio || !canPlayAudio(draft.audioCodec);
    sound.textContent = !draft?.audio ? 'No audio' : sound.disabled ? 'Audio unsupported' : video.muted ? 'Unmute' : 'Mute';
  }
  video.addEventListener('volumechange', showSound);
  sound.addEventListener('click', () => {
    if (ready && !locked && !sound.disabled) video.muted = !video.muted;
  });
  play.addEventListener('click', async () => {
    if (!ready || locked) return;
    if (!video.paused) { video.pause(); return; }
    if (time >= draft.end) seek(draft.start);
    try { await video.play(); }
    catch (error) { status.textContent = `Playback unavailable: ${error.message}`; }
  });

  async function release(id) {
    try {
      const res = await fetch(`/api/editor/${id}`, { method: 'DELETE', keepalive: true });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (error) { console.warn('Editor cleanup failed; the server will expire the draft.', error); }
  }
  function reset() {
    hideProgress();
    request?.abort();
    request = undefined;
    ready = false;
    grab = null;
    if (draft) {
      const id = draft.id;
      draft = undefined;
      video.pause();
      video.removeAttribute('src');
      video.load();
      release(id);
    }
    keys = [];
    markers.replaceChildren();
    el('workspace').hidden = true;
    open.hidden = false;
    close.hidden = true;
    status.textContent = 'Prepare the footage once to edit and export.';
  }
  close.addEventListener('click', () => {
    if (ready && !globalThis.confirm('Discard this framing edit and its keyframes?')) return;
    reset();
    changed();
  });
  function isCurrentVideo() { return draft && video.currentSrc.endsWith(`/api/editor/${draft.id}/video`); }
  video.addEventListener('loadeddata', () => {
    if (!isCurrentVideo() || ready) return;
    ready = true;
    showSound();
    hideProgress();
    el('workspace').hidden = false;
    status.textContent = '';
    close.textContent = 'Discard edit';
    renderMarkers();
    changed();
  });
  video.addEventListener('error', () => {
    if (!isCurrentVideo()) return;
    reset();
    status.textContent = 'The editor video could not be played. Reopen it or use Timed moves · enter times.';
    changed();
  });
  open.addEventListener('click', async () => {
    if (!config || request || draft || locked) return;
    const controller = new AbortController();
    request = controller;
    open.hidden = true;
    close.hidden = false;
    close.textContent = 'Cancel loading';
    showProgress({ stage: 'source' });
    try {
      const response = await fetch('/api/editor', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify(canPlayAudio('aac') || !canPlayAudio('mp3') ? config : { ...config, audioCodec: 'mp3' }), signal: controller.signal });
      const result = await readEditorPreparation(response, sample => {
        if (!controller.signal.aborted) showProgress(sample);
      });
      if (!/^[\da-f-]{36}$/.test(result.id) || !Array.isArray(result.crop) || result.crop.length !== 2 ||
        ![result.width, result.height, ...result.crop].every(n => Number.isInteger(n) && n > 0) ||
        !Number.isFinite(result.start) || !Number.isFinite(result.end) || result.end <= result.start) throw new Error('Invalid editor source metadata.');
      if (controller.signal.aborted) { release(result.id); return; }
      draft = result;
      time = draft.start;
      keys = [{ time, position: 50 }];
      timeline.min = String(time);
      timeline.max = String(draft.end);
      stage.style.width = `min(100%, ${52 * draft.width / draft.height}vh)`;
      stage.style.aspectRatio = `${draft.width} / ${draft.height}`;
      overlay.setAttribute('viewBox', `0 0 ${draft.width} ${draft.height}`);
      clearTimeout(staleEta);
      meter.hidden = false;
      meter.value = 100;
      estimate.textContent = '100%';
      status.textContent = 'Opening the first frame…';
      video.muted = false;
      video.src = `/api/editor/${draft.id}/video`;
      video.load();
    } catch (error) {
      if (controller.signal.aborted) return;
      reset();
      status.textContent = error.message;
      changed();
    } finally { if (request === controller) request = undefined; }
  });

  globalThis.addEventListener?.('pagehide', e => { if (!e.persisted) reset(); });
  return {
    configure(spec, visible, busy) {
      const next = JSON.stringify(spec);
      if (signature !== next) { reset(); config = spec; signature = next; }
      locked = busy || !visible;
      if (locked && ready && !video.paused) video.pause();
      if (!visible && request) reset();
      open.disabled = !config || locked;
    },
    selection() {
      return ready ? { editorId: draft.id, framing: { mode: 'keyframes', points: keys.map(p => ({ ...p })) } } : null;
    }
  };
}
