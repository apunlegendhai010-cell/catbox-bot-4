/* ==========================================================================
   MewPocket Timeline
   Progressive enhancement for Plyr's seek input.

   The native <input type="range"> stays in charge of pointer, touch and
   keyboard scrubbing (and keeps its ARIA slider role and Plyr's value text).
   This script draws the rail, buffered spans, watched history, chapter
   buttons, hover preview card, A-B loop region and resume prompt around it,
   then gets out of the way. Everything is optional: if a piece fails, Plyr's
   seek still works.

   Public API:
     MewTimeline.attach(videoOrRoot)   enhance now (the observer also does it)
     MewTimeline.scan(root)            scan for new players
   ========================================================================== */
(function () {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.MewTimeline && window.MewTimeline.__mewpocket) return;

  const STORAGE_PREFIX = 'mwp.timeline.v1:';
  const MIN_DURATION = 15;     // shorter clips are not worth resuming
  const MIN_RESUME = 8;        // don't prompt for the first few seconds
  const MIN_REMAINING = 10;    // nor when only the credits are left
  const PREVIEW_W = 320;
  const PREVIEW_H = 180;
  const MAX_PREVIEWS = 28;
  const SAVE_EVERY_MS = 2000;
  const LOOP_MIN = 0.3;         // shortest selectable loop (seconds)
  const LOOP_DEFAULT = 5;       // section created by a quick double-click on Loop

  const containerControllers = new WeakMap();

  // ---------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------
  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
  }

  function pad2(value) {
    return value < 10 ? '0' + value : String(value);
  }

  function formatTime(value) {
    let total = Math.floor(Number(value) || 0);
    if (total < 0) total = 0;
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    return hours > 0
      ? hours + ':' + pad2(minutes) + ':' + pad2(seconds)
      : minutes + ':' + pad2(seconds);
  }

  function make(tag, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function mediaDuration(video) {
    if (!video) return 0;
    const duration = Number(video.duration);
    return Number.isFinite(duration) && duration > 0 ? duration : 0;
  }

  function activeSource(video) {
    let src = video.currentSrc || video.getAttribute('src') || '';
    if (!src) {
      const sources = video.querySelectorAll('source[src]');
      for (let i = 0; i < sources.length; i++) {
        const value = sources[i].getAttribute('src');
        if (value) { src = value; break; }
      }
    }
    if (!src) return '';
    try { return new URL(src, location.href).href; } catch { return src; }
  }

  // Same file, whatever rendition or cache-busting query is playing. Stream
  // URLs and every rendition share /files/<name>, so progress carries across
  // a quality switch or stall step-down.
  function storageKeyFor(video) {
    const src = activeSource(video);
    if (!src) return '';
    try {
      const url = new URL(src);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        return STORAGE_PREFIX + url.origin + url.pathname;
      }
      return STORAGE_PREFIX + url.href;
    } catch {
      return STORAGE_PREFIX + src;
    }
  }

  // ---------------------------------------------------------------------
  // Watched history + resume persistence
  // ---------------------------------------------------------------------
  function mergeRanges(ranges, duration) {
    const out = [];
    const sorted = ranges
      .map(pair => {
        let start = Number(pair[0]);
        let end = Number(pair[1]);
        if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
        if (end < start) { const swap = start; start = end; end = swap; }
        if (duration > 0) {
          start = clamp(start, 0, duration);
          end = clamp(end, 0, duration);
        } else {
          start = Math.max(0, start);
          end = Math.max(start, end);
        }
        return end - start > 0.15 ? [start, end] : null;
      })
      .filter(Boolean)
      .sort((a, b) => a[0] - b[0]);
    for (const range of sorted) {
      const last = out[out.length - 1];
      if (last && range[0] <= last[1] + 0.6) {
        if (range[1] > last[1]) last[1] = range[1];
      } else {
        out.push([range[0], range[1]]);
      }
    }
    return out.length > 80 ? out.slice(-80) : out;
  }

  function readSaved(key) {
    if (!key) return null;
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object') return null;
      const duration = Number(data.d) || 0;
      const time = Number(data.t) || 0;
      return {
        t: Number.isFinite(time) && time > 0 ? time : 0,
        d: Number.isFinite(duration) && duration > 0 ? duration : 0,
        ranges: Array.isArray(data.ranges) ? mergeRanges(data.ranges, duration > 0 ? duration : 0) : [],
        completed: Boolean(data.completed),
        updated: Number(data.updated) || 0,
      };
    } catch { return null; }
  }

  let lastPrune = 0;
  function pruneSaved() {
    const now = Date.now();
    if (now - lastPrune < 300000) return;
    lastPrune = now;
    try {
      const entries = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (!key || key.indexOf(STORAGE_PREFIX) !== 0) continue;
        let updated = 0;
        try { updated = Number(JSON.parse(window.localStorage.getItem(key) || '{}').updated) || 0; } catch { /* skip */ }
        entries.push({ key, updated });
      }
      if (entries.length <= 80) return;
      entries.sort((a, b) => a.updated - b.updated);
      entries.slice(0, entries.length - 80).forEach(entry => {
        try { window.localStorage.removeItem(entry.key); } catch { /* full or blocked */ }
      });
    } catch { /* storage unavailable */ }
  }

  // ---------------------------------------------------------------------
  // Chapters: data-chapters JSON or a <track kind="chapters"> WebVTT file
  // ---------------------------------------------------------------------
  function normalizeChapters(raw) {
    if (!Array.isArray(raw)) return [];
    const list = [];
    raw.forEach(item => {
      let start;
      let title = '';
      if (typeof item === 'number') {
        start = item;
      } else if (typeof item === 'string' && item.trim() !== '' && Number.isFinite(Number(item))) {
        start = Number(item);
      } else if (Array.isArray(item)) {
        start = Number(item[0]);
        title = item[1] == null ? '' : String(item[1]);
      } else if (item && typeof item === 'object') {
        const value = item.start != null ? item.start
          : item.time != null ? item.time
            : item.t != null ? item.t : item.seconds;
        start = Number(value);
        const rawTitle = item.title != null ? item.title
          : item.label != null ? item.label
            : item.name != null ? item.name : item.text;
        title = rawTitle == null ? '' : String(rawTitle);
      }
      if (!Number.isFinite(start) || start < 0) return;
      title = title.replace(/\s+/g, ' ').trim();
      list.push({ start, title });
    });
    list.sort((a, b) => a.start - b.start);
    const deduped = [];
    for (const chapter of list) {
      const last = deduped[deduped.length - 1];
      if (last && Math.abs(last.start - chapter.start) < 0.05) {
        if (!last.title && chapter.title) last.title = chapter.title;
      } else {
        deduped.push(chapter);
      }
    }
    return deduped.slice(0, 150);
  }

  function parseChaptersAttribute(video) {
    const raw = video.getAttribute('data-chapters');
    if (!raw) return [];
    try {
      let data = JSON.parse(raw);
      if (data && !Array.isArray(data) && Array.isArray(data.chapters)) data = data.chapters;
      if (data && !Array.isArray(data) && Array.isArray(data.markers)) data = data.markers;
      return normalizeChapters(data);
    } catch { return []; }
  }

  function decodeEntities(text) {
    const area = document.createElement('textarea');
    area.innerHTML = text;
    return area.value;
  }

  function parseWebVtt(text) {
    const lines = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    const timing = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s+-->\s+/;
    const cues = [];
    let index = 0;
    while (index < lines.length) {
      const line = lines[index].trim();
      const match = timing.exec(line);
      if (!match) { index++; continue; }
      const start = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60
        + Number(match[3] || 0) + Number((match[4] || '0').padEnd(3, '0').slice(0, 3)) / 1000;
      index++;
      const titleLines = [];
      while (index < lines.length && lines[index].trim() !== '') {
        titleLines.push(lines[index].trim());
        index++;
      }
      let title = titleLines.join(' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      if (title) {
        try { title = decodeEntities(title).replace(/\s+/g, ' ').trim(); } catch { /* keep raw */ }
      }
      cues.push({ start, title });
    }
    return normalizeChapters(cues);
  }

  function loadChapters(video, onChapters) {
    const inline = parseChaptersAttribute(video);
    if (inline.length) { onChapters(inline); return; }

    let track = null;
    const tracks = video.querySelectorAll('track');
    for (let i = 0; i < tracks.length; i++) {
      if (String(tracks[i].getAttribute('kind') || '').toLowerCase() === 'chapters') {
        track = tracks[i];
        break;
      }
    }
    if (!track) return;

    const applyCues = () => {
      try {
        const cues = track.track && track.track.cues;
        if (!cues || !cues.length) return false;
        const list = [];
        for (let i = 0; i < cues.length; i++) {
          const cue = cues[i];
          list.push({
            start: Number(cue.startTime) || 0,
            title: String(cue.text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
          });
        }
        const normalized = normalizeChapters(list);
        if (normalized.length) { onChapters(normalized); return true; }
      } catch { /* cues not loadable */ }
      return false;
    };

    const src = track.getAttribute('src');
    if (!src) { applyCues(); return; }
    fetch(new URL(src, document.baseURI).href, { credentials: 'same-origin' })
      .then(response => {
        if (!response.ok) throw new Error('chapters ' + response.status);
        return response.text();
      })
      .then(text => {
        const list = parseWebVtt(text);
        if (list.length) onChapters(list);
        else applyCues();
      })
      .catch(() => { applyCues(); });
  }

  // ---------------------------------------------------------------------
  // Enhanced player
  // ---------------------------------------------------------------------
  function enhanceContainer(container) {
    if (!container || container.nodeType !== 1) return null;
    if (containerControllers.has(container)) return containerControllers.get(container);

    const progress = container.querySelector('.plyr__progress');
    if (!progress || progress.dataset.mwpTimeline === 'active') return null;
    const input = progress.querySelector('input[data-plyr="seek"]');
    const video = container.querySelector('video');
    if (!input || !video) return null;

    progress.dataset.mwpTimeline = 'active';
    progress.classList.add('mwp-tl');

    const compact = Boolean(video.closest('.album-file'));
    const canPersist = !compact;
    const cleanups = [];

    function listen(target, type, handler, options) {
      target.addEventListener(type, handler, options);
      cleanups.push(() => {
        try { target.removeEventListener(type, handler, options); } catch { /* gone */ }
      });
    }

    // ---- DOM: surface (rail, watched, buffered, played, hover marker) ----
    const surface = make('div', 'mwp-tl__surface');
    surface.setAttribute('aria-hidden', 'true');
    const rail = make('div', 'mwp-tl__rail');
    const watchedLayer = make('div', 'mwp-tl__layer mwp-tl__layer--watched');
    const bufferLayer = make('div', 'mwp-tl__layer mwp-tl__layer--buffer');
    const played = make('div', 'mwp-tl__played');
    const loopFill = make('div', 'mwp-tl__loop-fill');
    loopFill.hidden = true;
    rail.append(bufferLayer, watchedLayer, played, loopFill);
    const hoverMarker = make('div', 'mwp-tl__hover');
    surface.append(rail, hoverMarker);
    progress.insertBefore(surface, progress.firstChild);

    // ---- DOM: hover / scrub preview card ----
    const preview = make('div', 'mwp-tl__preview');
    preview.setAttribute('aria-hidden', 'true');
    preview.innerHTML = '<div class="mwp-tl__pv-media"><canvas class="mwp-tl__pv-canvas" width="' + PREVIEW_W
      + '" height="' + PREVIEW_H + '"></canvas></div>'
      + '<div class="mwp-tl__pv-info"><span class="mwp-tl__pv-time">0:00</span>'
      + '<span class="mwp-tl__pv-delta" hidden></span>'
      + '<span class="mwp-tl__pv-chapter" hidden></span></div>';
    const pvCanvas = preview.querySelector('.mwp-tl__pv-canvas');
    const pvTime = preview.querySelector('.mwp-tl__pv-time');
    const pvDelta = preview.querySelector('.mwp-tl__pv-delta');
    const pvChapter = preview.querySelector('.mwp-tl__pv-chapter');
    let pvCtx = null;
    try { pvCtx = pvCanvas.getContext('2d'); } catch { pvCtx = null; }
    progress.appendChild(preview);

    // ---- DOM: chapter markers ----
    const chaptersBox = make('div', 'mwp-tl__chapters');
    chaptersBox.hidden = true;
    chaptersBox.setAttribute('role', 'group');
    chaptersBox.setAttribute('aria-label', 'Chapters');
    progress.appendChild(chaptersBox);

    // ---- DOM: loop region handles + tooltip ----
    const loopLayer = make('div', 'mwp-tl__loop');
    loopLayer.hidden = true;
    const loopStartHandle = make('button', 'mwp-tl__loop-handle mwp-tl__loop-handle--start');
    const loopEndHandle = make('button', 'mwp-tl__loop-handle mwp-tl__loop-handle--end');
    [loopStartHandle, loopEndHandle].forEach((handle, index) => {
      handle.type = 'button';
      handle.setAttribute('role', 'slider');
      handle.setAttribute('aria-orientation', 'horizontal');
      handle.setAttribute('aria-label', index === 0 ? 'Loop start' : 'Loop end');
      handle.setAttribute('aria-valuemin', '0');
      handle.innerHTML = '<span class="mwp-tl__loop-tag" aria-hidden="true">' + (index === 0 ? 'A' : 'B') + '</span>';
      handle.hidden = true;
      loopLayer.appendChild(handle);
    });
    progress.appendChild(loopLayer);
    const loopTip = make('div', 'mwp-tl__loop-tip');
    loopTip.setAttribute('aria-hidden', 'true');
    loopTip.hidden = true;
    progress.appendChild(loopTip);

    // ---- DOM: loop button in the control bar ----
    let loopButton = null;
    const controls = container.querySelector('.plyr__controls');
    if (controls) {
      loopButton = make('button', 'plyr__control plyr__controls__item mwp-tl-loopbtn');
      loopButton.type = 'button';
      loopButton.setAttribute('aria-pressed', 'false');
      loopButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
        + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
        + '<path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/>'
        + '<path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>';
      const settingsButton = controls.querySelector(':scope > [data-plyr="settings"]');
      if (settingsButton) controls.insertBefore(loopButton, settingsButton);
      else controls.appendChild(loopButton);
    }

    // ---- DOM: resume pill (standalone players only) ----
    let resumePill = null;
    let resumeGo = null;
    let resumeLabel = null;
    let resumeClose = null;
    if (canPersist) {
      resumePill = make('div', 'mwp-tl-resume');
      resumePill.setAttribute('role', 'group');
      resumePill.setAttribute('aria-label', 'Resume playback');
      resumePill.setAttribute('aria-hidden', 'true');
      resumePill.innerHTML = '<button type="button" class="mwp-tl-resume__go">'
        + '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">'
        + '<path d="M8 5.5v13a1 1 0 0 0 1.52.85l10.2-6.5a1 1 0 0 0 0-1.7L9.52 4.65A1 1 0 0 0 8 5.5Z"/></svg>'
        + '<span></span></button>'
        + '<button type="button" class="mwp-tl-resume__close" aria-label="Dismiss resume prompt and start over">'
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true" focusable="false">'
        + '<path d="M6 6l12 12M18 6L6 18"/></svg></button>';
      container.appendChild(resumePill);
      resumeGo = resumePill.querySelector('.mwp-tl-resume__go');
      resumeLabel = resumeGo.querySelector('span');
      resumeClose = resumePill.querySelector('.mwp-tl-resume__close');
    }

    // ---- DOM: transient status message (screen-reader friendly) ----
    const loopToast = make('div', 'mwp-tl-toast');
    loopToast.setAttribute('role', 'status');
    loopToast.setAttribute('aria-live', 'polite');
    loopToast.setAttribute('aria-atomic', 'true');
    container.appendChild(loopToast);
    let toastTimer = 0;
    function announce(message, duration) {
      if (!loopToast || destroyed) return;
      if (toastTimer) clearTimeout(toastTimer);
      loopToast.textContent = message;
      loopToast.classList.add('is-visible');
      toastTimer = window.setTimeout(() => {
        toastTimer = 0;
        loopToast.classList.remove('is-visible');
      }, duration || 3600);
    }

    // ---- State ----
    let destroyed = false;
    let duration = 0;
    let loadedKey = '';
    let storageKey = '';
    let saved = null;
    let watched = [];
    let resumeAt = 0;
    let resumeOffered = false;
    let lastTime = null;
    let lastSaveAt = 0;
    let saveTimer = 0;
    let rafFill = 0;
    let chapters = [];
    let chapterSignature = '';

    // Loop state: loop = active { start, end }, loopArmed = start set and
    // waiting for an end point, loopDragging = handle being dragged.
    let loop = null;
    let loopArmed = null;
    let loopDragging = null;
    let loopTipFor = null;
    let rafLoop = 0;

    // Hover state
    let hoverVisible = false;
    let scrubbing = false;
    let pointerInside = false;
    let hoverRatio = 0;
    let desired = null;

    // Preview probe + cache
    let probe = null;
    let probeUrl = '';
    let previewSource = '';
    let previewsDisabled = false;
    let generation = 0;
    let inFlight = null;
    const previewCache = new Map();

    // ---- Fills ----
    function replaceSegments(layer, ranges, total, className) {
      let signature = '';
      for (let i = 0; i < ranges.length; i++) {
        signature += Math.round(ranges[i][0] / total * 10000) + ':' + Math.round(ranges[i][1] / total * 10000) + ';';
      }
      if (layer.dataset.mwpSig === signature) return;
      layer.dataset.mwpSig = signature;
      const fragment = document.createDocumentFragment();
      for (let i = 0; i < ranges.length; i++) {
        const start = clamp(ranges[i][0], 0, total);
        const end = clamp(ranges[i][1], 0, total);
        if (end - start <= 0.01) continue;
        const segment = make('span', className);
        segment.style.left = (start / total * 100).toFixed(3) + '%';
        segment.style.width = Math.max(0.35, (end - start) / total * 100).toFixed(3) + '%';
        fragment.appendChild(segment);
      }
      layer.textContent = '';
      layer.appendChild(fragment);
    }

    function bufferedSpans() {
      const ranges = [];
      try {
        const buffered = video.buffered;
        const limit = Math.min(buffered.length, 60);
        for (let i = 0; i < limit; i++) ranges.push([buffered.start(i), buffered.end(i)]);
      } catch { /* no buffered ranges yet */ }
      return ranges;
    }

    function renderFills() {
      if (destroyed) return;
      const total = mediaDuration(video);
      if (!total) {
        played.style.width = '0%';
        if (watchedLayer.firstChild) { watchedLayer.textContent = ''; watchedLayer.dataset.mwpSig = ''; }
        if (bufferLayer.firstChild) { bufferLayer.textContent = ''; bufferLayer.dataset.mwpSig = ''; }
        return;
      }
      const time = clamp(Number(video.currentTime) || 0, 0, total);
      played.style.width = (time / total * 100).toFixed(3) + '%';
      replaceSegments(watchedLayer, watched, total, 'mwp-tl__seg mwp-tl__watched');
      replaceSegments(bufferLayer, bufferedSpans(), total, 'mwp-tl__seg mwp-tl__buf');
    }

    function scheduleFills() {
      if (destroyed || rafFill) return;
      rafFill = window.requestAnimationFrame(() => {
        rafFill = 0;
        renderFills();
      });
    }

    // ---- Persistence ----
    function persistNow() {
      if (!canPersist || !storageKey) return;
      const total = mediaDuration(video);
      if (total < MIN_DURATION) return;
      const time = clamp(Number(video.currentTime) || 0, 0, total);
      if (time < 1 && watched.length === 0) return;
      const payload = {
        t: Math.round(time * 10) / 10,
        d: Math.round(total * 10) / 10,
        ranges: watched.map(range => [Math.round(range[0] * 10) / 10, Math.round(range[1] * 10) / 10]),
        completed: Boolean(video.ended),
        updated: Date.now(),
      };
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(payload));
        lastSaveAt = Date.now();
        pruneSaved();
      } catch { /* private mode or quota: play on without saving */ }
    }

    function queueSave(immediate) {
      if (!canPersist || destroyed) return;
      if (immediate) {
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
        persistNow();
        return;
      }
      if (saveTimer) return;
      const wait = Math.max(0, SAVE_EVERY_MS - (Date.now() - lastSaveAt));
      saveTimer = window.setTimeout(() => {
        saveTimer = 0;
        persistNow();
      }, wait);
    }

    function removeSaved() {
      if (!storageKey) return;
      try { window.localStorage.removeItem(storageKey); } catch { /* nothing to clear */ }
    }

    function addWatched(start, end) {
      if (!duration || !(end > start)) return;
      const next = mergeRanges(watched.concat([[start, end]]), duration);
      watched = next;
    }

    // ---- Resume pill ----
    function showResumePill() {
      if (!resumePill || !resumeLabel) return;
      const text = 'Resume from ' + formatTime(resumeAt);
      resumeLabel.textContent = text;
      resumeGo.setAttribute('aria-label', text);
      resumePill.classList.add('is-visible');
      resumePill.setAttribute('aria-hidden', 'false');
    }

    function hideResumePill() {
      if (!resumePill) return;
      resumePill.classList.remove('is-visible');
      resumePill.setAttribute('aria-hidden', 'true');
    }

    function maybeOfferResume() {
      if (!resumePill || compact || resumeOffered) return;
      const total = mediaDuration(video);
      if (total < MIN_DURATION) return;
      resumeOffered = true;
      if (!saved || saved.completed) return;
      const time = Number(saved.t) || 0;
      if (time < MIN_RESUME || time > total - MIN_REMAINING) return;
      resumeAt = time;
      showResumePill();
    }

    if (resumeGo) {
      listen(resumeGo, 'click', event => {
        event.preventDefault();
        event.stopPropagation();
        const time = resumeAt;
        resumeAt = 0;
        hideResumePill();
        const total = mediaDuration(video);
        if (!(time > 0) || !total) return;
        const target = clamp(time, 0, Math.max(0, total - 0.05));
        try { video.currentTime = target; } catch { return; }
        lastTime = target;
        const playing = video.play();
        if (playing && typeof playing.catch === 'function') playing.catch(() => {});
      });
    }
    if (resumeClose) {
      listen(resumeClose, 'click', event => {
        event.preventDefault();
        event.stopPropagation();
        const wasPlaying = !video.paused;
        resumeAt = 0;
        hideResumePill();
        watched = [];
        lastTime = wasPlaying ? (Number(video.currentTime) || 0) : null;
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
        removeSaved();
        scheduleFills();
      });
    }

    // ---- Preview capture queue ----
    function previewsAllowed() {
      if (previewsDisabled || !pvCtx || destroyed) return false;
      if (!duration || duration <= 0) return false;
      if (!video.videoWidth) return false;
      const connection = navigator.connection || {};
      if (connection.saveData) return false;
      const type = String(connection.effectiveType || '');
      if (type === 'slow-2g' || type === '2g') return false;
      return true;
    }

    function bucketFor(time) {
      const step = duration > 1800 ? 3 : duration > 600 ? 2 : 1;
      const maxTime = Math.max(0, duration - 0.05);
      const index = Math.floor(clamp(time, 0, maxTime) / step);
      return {
        key: step + ':' + index,
        time: clamp(index * step + Math.min(step / 2, 0.5), 0, maxTime),
      };
    }

    function clearProbe() {
      if (!probe) return;
      try {
        probe.pause();
        probe.removeAttribute('src');
        probe.load();
      } catch { /* already empty */ }
      probeUrl = '';
    }

    function resetPreviewSource(source) {
      previewSource = source || '';
      generation++;
      previewCache.clear();
      inFlight = null;
      desired = null;
      previewsDisabled = false;
      clearProbe();
      if (pvCtx) {
        try { pvCtx.clearRect(0, 0, PREVIEW_W, PREVIEW_H); } catch { /* noop */ }
      }
      preview.classList.remove('is-loading', 'is-bare');
    }

    function syncPreviewSource() {
      const source = activeSource(video);
      if (!source || source === previewSource) return false;
      resetPreviewSource(source);
      return true;
    }

    function ensureProbe(source) {
      if (!probe) {
        probe = document.createElement('video');
        probe.className = 'mwp-tl__probe';
        probe.muted = true;
        probe.defaultMuted = true;
        probe.playsInline = true;
        probe.preload = 'auto';
        probe.tabIndex = -1;
        probe.setAttribute('muted', '');
        probe.setAttribute('playsinline', '');
        probe.setAttribute('aria-hidden', 'true');
        (document.body || document.documentElement).appendChild(probe);
        probeUrl = '';
      }
      if (probeUrl !== source) {
        probeUrl = source;
        probe.src = source;
        try { probe.load(); } catch { /* source will load on play/seek */ }
      }
      return probe;
    }

    function probeWait(media, events, timeout, request) {
      return new Promise((resolve, reject) => {
        let settled = false;
        function finish(error) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          events.forEach(name => media.removeEventListener(name, onReady));
          media.removeEventListener('error', onError);
          if (error) reject(error); else resolve();
        }
        function onReady() { finish(null); }
        function onError() { finish(new Error('preview media error')); }
        const timer = setTimeout(() => finish(new Error('preview timeout')), timeout);
        const poll = setInterval(() => {
          if (request.token !== generation) finish(new Error('preview aborted'));
        }, 80);
        events.forEach(name => media.addEventListener(name, onReady));
        media.addEventListener('error', onError);
      });
    }

    function waitForFrame(media, request) {
      return new Promise(resolve => {
        let settled = false;
        function done() {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        }
        const timer = setTimeout(done, 300);
        const poll = setInterval(() => {
          if (request.token !== generation) done();
        }, 80);
        try {
          if (typeof media.requestVideoFrameCallback === 'function') {
            media.requestVideoFrameCallback(done);
          } else {
            done();
          }
        } catch { done(); }
      });
    }

    async function capturePreview(request) {
      const aborted = () => request.token !== generation;
      if (aborted()) throw new Error('preview aborted');
      const media = ensureProbe(request.source);

      if (media.readyState < 1) {
        await probeWait(media, ['loadedmetadata', 'loadeddata', 'canplay'], 8000, request);
      }
      if (aborted()) throw new Error('preview aborted');
      if (media.error) throw new Error('preview media error');

      const mediaDurationValue = mediaDuration(media) || duration;
      const maxTime = Math.max(0, mediaDurationValue - 0.06);
      const target = clamp(request.time, 0, maxTime);
      if (Math.abs((Number(media.currentTime) || 0) - target) > 0.04) {
        const seeked = probeWait(media, ['seeked'], 6000, request);
        try { media.currentTime = target; } catch (error) { throw error; }
        await seeked;
      }
      if (aborted()) throw new Error('preview aborted');
      if (media.readyState < 2) {
        await probeWait(media, ['loadeddata', 'canplay', 'canplaythrough'], 5000, request);
      }
      if (aborted()) throw new Error('preview aborted');
      await waitForFrame(media, request);
      if (aborted()) throw new Error('preview aborted');
      if (!media.videoWidth || !media.videoHeight) throw new Error('preview has no frame');

      const canvas = document.createElement('canvas');
      canvas.width = PREVIEW_W;
      canvas.height = PREVIEW_H;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('preview canvas unavailable');
      // Cover-crop the frame into the 16:9 card so portrait and ultrawide
      // videos stay recognisable instead of stretching.
      const sourceRatio = media.videoWidth / media.videoHeight;
      const targetRatio = PREVIEW_W / PREVIEW_H;
      let sx = 0;
      let sy = 0;
      let sw = media.videoWidth;
      let sh = media.videoHeight;
      if (sourceRatio > targetRatio) {
        sw = media.videoHeight * targetRatio;
        sx = (media.videoWidth - sw) / 2;
      } else if (sourceRatio < targetRatio) {
        sh = media.videoWidth / targetRatio;
        sy = (media.videoHeight - sh) / 2;
      }
      ctx.drawImage(media, sx, sy, sw, sh, 0, 0, PREVIEW_W, PREVIEW_H);
      return canvas;
    }

    function drawCachedFrame(canvas) {
      try {
        pvCtx.clearRect(0, 0, PREVIEW_W, PREVIEW_H);
        pvCtx.drawImage(canvas, 0, 0, PREVIEW_W, PREVIEW_H);
        preview.classList.remove('is-loading');
        preview.classList.remove('is-bare');
        return true;
      } catch {
        previewsDisabled = true;
        desired = null;
        preview.classList.remove('is-loading');
        preview.classList.add('is-bare');
        return false;
      }
    }

    function refreshPreview() {
      if (!hoverVisible) return;
      if (!desired || !desired.allowed) {
        preview.classList.remove('is-loading');
        preview.classList.add('is-bare');
        return;
      }
      const cached = previewCache.get(desired.key);
      if (cached) {
        drawCachedFrame(cached);
        return;
      }
      preview.classList.add('is-loading');
      preview.classList.remove('is-bare');
      ensureCapture();
    }

    function ensureCapture() {
      if (destroyed || inFlight || !desired || !desired.allowed || !desired.key) return;
      if (previewCache.has(desired.key)) { refreshPreview(); return; }
      const request = {
        key: desired.key,
        time: desired.time,
        source: previewSource,
        token: generation,
      };
      inFlight = request;
      capturePreview(request).then(canvas => {
        if (inFlight === request) inFlight = null;
        if (request.token !== generation) return;
        previewCache.set(request.key, canvas);
        while (previewCache.size > MAX_PREVIEWS) {
          const oldest = previewCache.keys().next().value;
          previewCache.delete(oldest);
        }
        if (hoverVisible && desired && desired.key === request.key) {
          drawCachedFrame(canvas);
        }
        if (hoverVisible && desired && desired.allowed && !previewCache.has(desired.key)) {
          ensureCapture();
        }
      }).catch(() => {
        if (inFlight === request) inFlight = null;
        if (request.token !== generation) return; // source switched: try again there
        previewsDisabled = true;
        desired = null;
        if (hoverVisible) {
          preview.classList.remove('is-loading');
          preview.classList.add('is-bare');
        }
      });
    }

    // ---- Hover card ----
    function ptrOnLoopHandle(target) {
      return Boolean(target && target.closest && target.closest('.mwp-tl__loop-handle'));
    }

    function hideHover() {
      if (!hoverVisible) return;
      hoverVisible = false;
      desired = null;
      progress.classList.remove('is-hovering');
      preview.classList.remove('is-visible');
    }

    function positionPreview(ratio) {
      const rect = progress.getBoundingClientRect();
      const width = rect.width;
      if (!width) return;
      const cardWidth = preview.offsetWidth || 176;
      const half = cardWidth / 2;
      const x = clamp(ratio, 0, 1) * width;
      // Keep the whole card on the rail where there is room; on very narrow
      // players center it instead of pushing it off one side.
      const center = width >= cardWidth + 8
        ? clamp(x, half + 4, width - half - 4)
        : width / 2;
      preview.style.left = center.toFixed(1) + 'px';
    }

    function setHover(ratio) {
      if (destroyed) return;
      const total = mediaDuration(video);
      if (!total) { hideHover(); return; }
      ratio = clamp(Number(ratio) || 0, 0, 1);
      hoverRatio = ratio;
      hoverVisible = true;
      pointerInside = true;
      progress.classList.add('is-hovering');
      hoverMarker.style.left = (ratio * 100).toFixed(3) + '%';

      const time = ratio * total;
      pvTime.textContent = formatTime(time);

      const delta = time - (Number(video.currentTime) || 0);
      if (Math.abs(delta) >= 1) {
        pvDelta.hidden = false;
        pvDelta.textContent = (delta > 0 ? '+' : '\u2212') + formatTime(Math.abs(delta));
      } else {
        pvDelta.hidden = true;
        pvDelta.textContent = '';
      }

      const chapter = chapterAt(time);
      if (chapter && chapter.title) {
        pvChapter.hidden = false;
        pvChapter.textContent = chapter.title;
      } else {
        pvChapter.hidden = true;
        pvChapter.textContent = '';
      }

      preview.classList.add('is-visible');
      syncPreviewSource();

      if (previewsAllowed()) {
        const bucket = bucketFor(time);
        desired = { key: bucket.key, time: bucket.time, allowed: true };
      } else {
        desired = { key: '', time: 0, allowed: false };
      }
      refreshPreview();
      positionPreview(ratio);
    }

    function hoverFromClientX(clientX) {
      const rect = progress.getBoundingClientRect();
      if (!rect.width) return;
      setHover((clientX - rect.left) / rect.width);
    }

    function onPointerEnter() {
      pointerInside = true;
    }

    function onPointerMove(event) {
      pointerInside = true;
      if (event.pointerType === 'touch' && !scrubbing) return;
      if (loopDragging) return;
      if (ptrOnLoopHandle(event.target)) { hideHover(); return; }
      if (typeof event.clientX !== 'number') return;
      hoverFromClientX(event.clientX);
    }

    function onPointerDown(event) {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      scrubbing = true;
      pointerInside = true;
      progress.classList.add('is-scrubbing');
      if (typeof event.clientX === 'number') { try { hoverFromClientX(event.clientX); } catch { /* noop */ } }
    }

    function onPointerLeave() {
      pointerInside = false;
      if (!scrubbing) hideHover();
    }

    function endScrub(event) {
      if (!scrubbing) return;
      scrubbing = false;
      progress.classList.remove('is-scrubbing');
      if (!pointerInside || (event && event.pointerType === 'touch')) {
        hideHover();
      } else if (event && typeof event.clientX === 'number' && event.clientX > 0) {
        hoverFromClientX(event.clientX);
      }
    }

    // ---- Chapters ----
    function chapterAt(time) {
      let match = null;
      for (let i = 0; i < chapters.length; i++) {
        if (chapters[i].start <= time + 0.001) match = chapters[i];
        else break;
      }
      return match;
    }

    function renderChapters() {
      const total = mediaDuration(video);
      const list = total > 0 ? chapters.filter(chapter => chapter.start <= total + 0.05) : [];
      let signature = total > 0 ? total.toFixed(2) + '|' : '0|';
      for (let i = 0; i < list.length; i++) signature += list[i].start + ':' + list[i].title + '|';
      if (signature === chapterSignature) return;
      chapterSignature = signature;
      chaptersBox.textContent = '';
      if (!list.length) {
        chaptersBox.hidden = true;
        return;
      }
      chaptersBox.hidden = false;
      const fragment = document.createDocumentFragment();
      list.forEach((chapter, index) => {
        const button = make('button', 'mwp-tl__chapter');
        button.type = 'button';
        button.style.left = (clamp(chapter.start / total, 0, 1) * 100).toFixed(3) + '%';
        button.dataset.start = String(chapter.start);
        const label = chapter.title || ('Chapter ' + (index + 1));
        button.setAttribute('aria-label', label + ' at ' + formatTime(chapter.start));
        button.addEventListener('pointerdown', event => event.stopPropagation());
        button.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          const wanted = Number(button.dataset.start);
          if (!Number.isFinite(wanted)) return;
          // Choosing a chapter is choosing where to be; drop the old resume offer.
          resumeAt = 0;
          hideResumePill();
          seekTo(wanted);
        });
        fragment.appendChild(button);
      });
      chaptersBox.appendChild(fragment);
    }

    loadChapters(video, list => {
      if (destroyed) return;
      chapters = list;
      chapterSignature = '';
      renderChapters();
    });

    // ---- Seeking ----
    function seekTo(seconds) {
      const total = mediaDuration(video);
      if (!total) return;
      const target = clamp(Number(seconds) || 0, 0, Math.max(0, total - 0.05));
      try { video.currentTime = target; } catch { return; }
      lastTime = null;
      scheduleFills();
    }

    function seekBy(delta) {
      const total = mediaDuration(video);
      if (!total) return;
      seekTo((Number(video.currentTime) || 0) + delta);
    }

    function seekFrame(direction) {
      if (!video.paused) return;
      seekBy(direction / 30);
    }

    // ---- A-B loop region ----
    function stopLoopTicker() {
      if (rafLoop) { window.cancelAnimationFrame(rafLoop); rafLoop = 0; }
    }

    function startLoopTicker() {
      if (rafLoop || destroyed || !loop || video.paused) return;
      const tick = () => {
        rafLoop = 0;
        if (destroyed || !loop || video.paused) return;
        loopWrapIfNeeded();
        if (!destroyed && loop && !video.paused) {
          rafLoop = window.requestAnimationFrame(tick);
        }
      };
      rafLoop = window.requestAnimationFrame(tick);
    }

    // Called on every animation frame while playing, and from timeupdate as
    // a fallback when the tab is in the background (rAF is throttled there).
    function loopWrapIfNeeded() {
      if (!loop || destroyed) return false;
      const total = mediaDuration(video);
      if (!total) return false;
      const start = clamp(loop.start, 0, total);
      const end = clamp(loop.end, 0, total);
      const time = Number(video.currentTime) || 0;
      const paused = video.paused && !video.ended;
      if (!video.ended && (paused || time < end - 0.01)) return false;
      const target = clamp(start, 0, Math.max(0, total - 0.05));
      try { video.currentTime = target; } catch { return false; }
      lastTime = null;
      return true;
    }

    function hideLoopTip() {
      loopTipFor = null;
      if (!loopTip) return;
      loopTip.hidden = true;
      loopTip.classList.remove('is-visible');
    }

    function updateLoopTip() {
      if (!loopTip || !loopTipFor) return;
      const which = loopTipFor;
      let time = null;
      if (which === 'start') time = loop ? loop.start : loopArmed;
      else if (which === 'end' && loop) time = loop.end;
      const total = mediaDuration(video);
      if (!Number.isFinite(time) || !total) { hideLoopTip(); return; }
      loopTip.textContent = (which === 'start' ? 'Loop start' : 'Loop end') + ' · ' + formatTime(time);
      loopTip.hidden = false;
      loopTip.classList.add('is-visible');
      const rect = progress.getBoundingClientRect();
      if (!rect.width) return;
      const width = loopTip.offsetWidth || 124;
      const half = width / 2;
      const x = clamp(time / total, 0, 1) * rect.width;
      const center = rect.width >= width + 8
        ? clamp(x, half + 4, rect.width - half - 4)
        : rect.width / 2;
      loopTip.style.left = center.toFixed(1) + 'px';
    }

    function showLoopTip(which) {
      loopTipFor = which;
      updateLoopTip();
    }

    function renderLoopButton() {
      if (!loopButton) return;
      const total = mediaDuration(video);
      const tooShort = total > 0 && total < LOOP_MIN;
      const unavailable = total < LOOP_MIN;
      loopButton.disabled = unavailable;
      let state = 'off';
      let label = 'Loop a section';
      let hint = 'Loop a section (A sets the start, B sets the end)';
      if (loop) {
        state = 'active';
        label = 'Turn off loop ' + formatTime(loop.start) + ' to ' + formatTime(loop.end);
        hint = 'Looping ' + formatTime(loop.start) + '–' + formatTime(loop.end) + ' (click to clear, or press X)';
      } else if (loopArmed !== null) {
        state = 'armed';
        label = 'Set loop end after ' + formatTime(loopArmed);
        hint = 'Loop start ' + formatTime(loopArmed) + ' — click to set the end at the playhead (or press B)';
      } else if (unavailable) {
        label = tooShort ? 'Video too short to loop' : 'Loop a section';
        hint = tooShort ? label : hint;
      }
      loopButton.dataset.state = state;
      loopButton.setAttribute('aria-pressed', state === 'active' ? 'true' : 'false');
      loopButton.setAttribute('aria-label', label);
      loopButton.setAttribute('title', hint);
    }

    function renderLoop() {
      if (destroyed) return;
      const total = mediaDuration(video);
      const hasRegion = Boolean(loop && total > 0);
      const hasArmed = !hasRegion && loopArmed !== null && total > 0;

      if (!hasRegion && !hasArmed) {
        loopLayer.hidden = true;
        loopFill.hidden = true;
        loopStartHandle.hidden = true;
        loopEndHandle.hidden = true;
        loopFill.style.left = '';
        loopFill.style.width = '';
        progress.classList.remove('has-loop');
        hideLoopTip();
        renderLoopButton();
        return;
      }

      const startTime = hasRegion ? loop.start : loopArmed;
      const startPct = clamp(startTime / total, 0, 1) * 100;
      loopLayer.hidden = false;
      loopStartHandle.hidden = false;
      loopStartHandle.style.left = startPct.toFixed(3) + '%';
      loopStartHandle.setAttribute('aria-valuemax', total.toFixed(2));
      loopStartHandle.setAttribute('aria-valuenow', startTime.toFixed(2));
      loopStartHandle.setAttribute('aria-valuetext', formatTime(startTime));

      if (hasRegion) {
        const endPct = clamp(loop.end / total, 0, 1) * 100;
        loopEndHandle.hidden = false;
        loopEndHandle.style.left = endPct.toFixed(3) + '%';
        loopEndHandle.setAttribute('aria-valuemax', total.toFixed(2));
        loopEndHandle.setAttribute('aria-valuenow', loop.end.toFixed(2));
        loopEndHandle.setAttribute('aria-valuetext', formatTime(loop.end));
        loopFill.hidden = false;
        loopFill.style.left = startPct.toFixed(3) + '%';
        loopFill.style.width = Math.max(0, endPct - startPct).toFixed(3) + '%';
        progress.classList.add('has-loop');
      } else {
        loopEndHandle.hidden = true;
        loopFill.hidden = true;
        loopFill.style.left = '';
        loopFill.style.width = '';
        progress.classList.remove('has-loop');
      }

      if (loopTipFor) updateLoopTip();
      renderLoopButton();
    }

    function syncLoopDuration() {
      const total = mediaDuration(video);
      if (!total) {
        if (loop || loopArmed !== null) clearLoop(true);
        else renderLoopButton();
        return;
      }
      const minGap = Math.min(LOOP_MIN, total);
      if (loop) {
        const end = Math.min(loop.end, total);
        const start = clamp(loop.start, 0, Math.max(0, end - minGap));
        if (end - start <= 0.01) {
          loop = null;
          stopLoopTicker();
        } else {
          loop = { start, end };
        }
      } else if (loopArmed !== null) {
        loopArmed = clamp(loopArmed, 0, Math.max(0, total - minGap));
      }
      renderLoop();
    }

    function clearLoop(silent) {
      if (!loop && loopArmed === null) return false;
      loop = null;
      loopArmed = null;
      loopDragging = null;
      stopLoopTicker();
      progress.classList.remove('is-loop-dragging');
      if (loopStartHandle) loopStartHandle.classList.remove('is-dragging');
      if (loopEndHandle) loopEndHandle.classList.remove('is-dragging');
      renderLoop();
      if (!silent) announce('Loop cleared');
      return true;
    }

    function activateLoop(start, end) {
      const total = mediaDuration(video);
      if (!total || total < LOOP_MIN) return false;
      const minGap = Math.min(LOOP_MIN, total);
      let a = clamp(Number(start) || 0, 0, total);
      let b = clamp(Number(end) || 0, 0, total);
      if (b - a < minGap) {
        b = Math.min(total, a + minGap);
        a = Math.max(0, b - minGap);
      }
      if (b - a <= 0.01) return false;
      loop = { start: a, end: b };
      loopArmed = null;
      const time = Number(video.currentTime) || 0;
      if (time < a - 0.05 || time >= b - 0.02) {
        try { video.currentTime = a; } catch { /* keep current frame */ }
        lastTime = null;
      }
      renderLoop();
      if (!video.paused) startLoopTicker();
      announce('Looping ' + formatTime(a) + ' – ' + formatTime(b) + ' · press X to clear');
      return true;
    }

    function armLoopStart(time) {
      const total = mediaDuration(video);
      if (!total || total < LOOP_MIN) {
        announce('This video is too short to loop');
        return false;
      }
      const minGap = Math.min(LOOP_MIN, total);
      if (loop) {
        const nextStart = clamp(Number(time) || 0, 0, Math.max(0, loop.end - minGap));
        loop = { start: nextStart, end: loop.end };
        renderLoop();
        announce('Loop start ' + formatTime(nextStart) + ' · looping ' + formatTime(loop.start) + ' – ' + formatTime(loop.end));
        return true;
      }
      const start = clamp(Number(time) || 0, 0, Math.max(0, total - minGap));
      loopArmed = start;
      renderLoop();
      announce('Loop start ' + formatTime(start) + ' — play to the end point, then press B or click Loop');
      return true;
    }

    function setLoopEndAt(time) {
      const total = mediaDuration(video);
      if (!total || total < LOOP_MIN) {
        announce('This video is too short to loop');
        return false;
      }
      const t = clamp(Number(time) || 0, 0, total);
      const minGap = Math.min(LOOP_MIN, total);
      if (loop) {
        const end = clamp(t, Math.min(total, loop.start + minGap), total);
        loop = { start: clamp(loop.start, 0, Math.max(0, end - minGap)), end };
        renderLoop();
        if (!video.paused && (Number(video.currentTime) || 0) >= loop.end - 0.02) loopWrapIfNeeded();
        announce('Loop end ' + formatTime(end) + ' · looping ' + formatTime(loop.start) + ' – ' + formatTime(loop.end));
        return true;
      }
      if (loopArmed === null) {
        if (t >= minGap) return activateLoop(0, t);
        loopArmed = 0;
        renderLoop();
        announce('Loop start 0:00 — play forward, then press B or click Loop to set the end');
        return false;
      }
      const armed = loopArmed;
      if (t < armed - minGap) {
        // The end point was placed before the start: use the two points as a
        // valid region in their natural order.
        return activateLoop(t, armed);
      }
      let end = t;
      if (end - armed < minGap) end = Math.min(total, armed + minGap);
      let start = armed;
      if (end - start < minGap) start = Math.max(0, end - minGap);
      return activateLoop(start, end);
    }

    function onLoopButtonClick(event) {
      if (!loopButton || destroyed || event.defaultPrevented) return;
      const total = mediaDuration(video);
      if (!total || total < LOOP_MIN) return;
      if (loop) {
        clearLoop();
        return;
      }
      const time = Number(video.currentTime) || 0;
      if (loopArmed === null) {
        armLoopStart(time);
        return;
      }
      const armed = loopArmed;
      if (time >= armed + LOOP_MIN || time <= armed - LOOP_MIN) {
        setLoopEndAt(time);
        return;
      }
      // Clicked again near the same spot: pick a sensible default section
      // starting at A so one quick click-pause-click still produces a loop.
      const span = Math.min(LOOP_DEFAULT, total);
      let a = armed;
      let b = a + span;
      if (b > total) {
        b = total;
        a = Math.max(0, b - span);
      }
      activateLoop(a, b);
    }

    function loopTimeFromPointer(event) {
      const rect = progress.getBoundingClientRect();
      const total = mediaDuration(video);
      if (!rect.width || !total) return null;
      return clamp((event.clientX - rect.left) / rect.width, 0, 1) * total;
    }

    function updateLoopHandle(which, time) {
      const total = mediaDuration(video);
      if (!total) return;
      const minGap = Math.min(LOOP_MIN, total);
      if (loop) {
        if (which === 'start') {
          loop.start = clamp(time, 0, Math.max(0, loop.end - minGap));
        } else {
          loop.end = clamp(time, Math.min(total, loop.start + minGap), total);
          loop.start = clamp(loop.start, 0, Math.max(0, loop.end - minGap));
        }
        renderLoop();
        if (!video.paused && (Number(video.currentTime) || 0) >= loop.end - 0.02) loopWrapIfNeeded();
      } else if (which === 'start' && loopArmed !== null) {
        loopArmed = clamp(time, 0, Math.max(0, total - minGap));
        renderLoop();
      }
    }

    function onLoopHandleDown(which, event) {
      if (destroyed || event.defaultPrevented) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (which === 'end' && !loop) return;
      if (which === 'start' && !loop && loopArmed === null) return;
      event.preventDefault();
      event.stopPropagation();
      hideHover();
      loopDragging = which;
      progress.classList.add('is-loop-dragging');
      loopStartHandle.classList.toggle('is-dragging', which === 'start');
      loopEndHandle.classList.toggle('is-dragging', which === 'end');
      if (event.pointerId !== undefined) {
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* optional */ }
      }
      showLoopTip(which);
    }

    function onWindowLoopMove(event) {
      if (!loopDragging) return;
      const time = loopTimeFromPointer(event);
      if (time !== null) updateLoopHandle(loopDragging, time);
    }

    function finishLoopDrag() {
      if (!loopDragging) return;
      loopDragging = null;
      progress.classList.remove('is-loop-dragging');
      if (loopStartHandle) loopStartHandle.classList.remove('is-dragging');
      if (loopEndHandle) loopEndHandle.classList.remove('is-dragging');
      hideLoopTip();
    }

    function onLoopHandleKey(which, event) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const total = mediaDuration(video);
      if (!total) return;
      const current = which === 'start' ? (loop ? loop.start : loopArmed) : (loop ? loop.end : null);
      if (!Number.isFinite(current)) return;
      const step = event.shiftKey ? 0.1 : 1;
      let next = null;
      switch (event.key) {
        case 'ArrowLeft': case 'ArrowDown': next = current - step; break;
        case 'ArrowRight': case 'ArrowUp': next = current + step; break;
        case 'PageDown': next = current - 10; break;
        case 'PageUp': next = current + 10; break;
        case 'Home': next = 0; break;
        case 'End': next = total; break;
        case 'Delete': case 'Backspace': case 'Escape':
          event.preventDefault();
          event.stopPropagation();
          clearLoop();
          return;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
      showLoopTip(which);
      updateLoopHandle(which, next);
    }

    function bindLoopHandle(handle, which) {
      listen(handle, 'pointerdown', event => onLoopHandleDown(which, event));
      listen(handle, 'pointerenter', event => {
        if (event.pointerType === 'touch' || loopDragging) return;
        showLoopTip(which);
      });
      listen(handle, 'pointerleave', () => {
        if (!loopDragging && document.activeElement !== handle) hideLoopTip();
      });
      listen(handle, 'focus', () => {
        if (!loopDragging) showLoopTip(which);
      });
      listen(handle, 'blur', () => {
        if (loopDragging === which) return;
        let hovered = false;
        try { hovered = handle.matches(':hover'); } catch { hovered = false; }
        if (!hovered) hideLoopTip();
      });
      listen(handle, 'keydown', event => onLoopHandleKey(which, event));
    }

    bindLoopHandle(loopStartHandle, 'start');
    bindLoopHandle(loopEndHandle, 'end');
    if (loopButton) listen(loopButton, 'click', onLoopButtonClick);

    // ---- Video events ----
    function onLoadedMetadata() {
      if (destroyed) return;
      duration = mediaDuration(video);
      const key = storageKeyFor(video);
      if (key && key !== loadedKey) {
        loadedKey = key;
        storageKey = canPersist ? key : '';
        resumeOffered = false;
        resumeAt = 0;
        hideResumePill();
        lastTime = null;
        clearLoop(true);
        if (canPersist) {
          saved = readSaved(key);
          watched = saved ? saved.ranges.map(range => [range[0], range[1]]) : [];
        } else {
          saved = null;
          watched = [];
        }
      } else if (key && storageKey !== key) {
        storageKey = canPersist ? key : '';
      }
      syncLoopDuration();
      maybeOfferResume();
      renderChapters();
      const sourceChanged = syncPreviewSource();
      if (sourceChanged && hoverVisible) setHover(hoverRatio);
      scheduleFills();
    }

    function onDurationChange() {
      if (destroyed) return;
      duration = mediaDuration(video);
      if (!loadedKey) onLoadedMetadata();
      else { syncLoopDuration(); renderChapters(); scheduleFills(); }
    }

    function onTimeUpdate() {
      if (destroyed) return;
      duration = mediaDuration(video);
      if (!duration) return;
      if (loop && loopWrapIfNeeded()) {
        scheduleFills();
        queueSave(false);
        return;
      }
      const time = clamp(Number(video.currentTime) || 0, 0, duration);
      if (lastTime !== null) {
        const delta = time - lastTime;
        const rate = Math.max(1, Number(video.playbackRate) || 1);
        if (delta > 0.12 && delta <= 0.6 + rate * 3) addWatched(lastTime, time);
      }
      lastTime = time;

      if (resumeAt > 0 && time > resumeAt + 5) {
        // The viewer simply kept watching from the start and passed the mark.
        resumeAt = 0;
        hideResumePill();
      }
      scheduleFills();
      queueSave(false);
    }

    function onProgress() { scheduleFills(); }
    function onPlay() {
      if (loop) {
        loopWrapIfNeeded();
        startLoopTicker();
      }
      scheduleFills();
    }
    function onSeeking() { lastTime = null; scheduleFills(); }
    function onSeeked() {
      const time = Number(video.currentTime) || 0;
      lastTime = time;
      if (loop && (time < loop.start - 0.2 || time > loop.end + 0.2)) {
        // An explicit jump outside the region leaves the loop.
        clearLoop();
      }
      scheduleFills();
      queueSave(false);
    }
    function onPause() {
      stopLoopTicker();
      queueSave(true);
      scheduleFills();
    }
    function onEmptied() {
      duration = 0;
      lastTime = null;
      clearLoop(true);
      hideHover();
      renderFills();
    }
    function onEnded() {
      if (loop) {
        try {
          video.currentTime = loop.start;
          lastTime = null;
          const played = video.play();
          if (played && typeof played.catch === 'function') played.catch(() => {});
          return;
        } catch { /* fall through to normal end handling */ }
      }
      resumeAt = 0;
      hideResumePill();
      lastTime = null;
      const total = mediaDuration(video);
      if (!total) return;
      watched = [[0, total]];
      scheduleFills();
      if (canPersist && storageKey && total >= MIN_DURATION) {
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
        try {
          window.localStorage.setItem(storageKey, JSON.stringify({
            t: Math.round(total * 10) / 10,
            d: Math.round(total * 10) / 10,
            ranges: [[0, Math.round(total * 10) / 10]],
            completed: true,
            updated: Date.now(),
          }));
          lastSaveAt = Date.now();
        } catch { /* storage unavailable */ }
      }
    }

    // ---- Keyboard shortcuts (capture, before Plyr's own L = loop) ----
    function onKeyDown(event) {
      if (event.defaultPrevented) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target;
      const tag = target && target.tagName ? target.tagName : '';
      if (target && target.isContentEditable) return;
      if (target && target.closest && target.closest('.mwp-tl__loop-handle')) return;
      if (tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (tag === 'INPUT' && !(target.matches && target.matches('[data-plyr="seek"]'))) return;
      if (!mediaDuration(video)) return;

      const key = event.key;
      let handled = true;
      switch (key) {
        case 'j': case 'J': seekBy(-10); break;
        case 'l': case 'L': seekBy(10); break;
        case 'ArrowLeft':
          if (!event.shiftKey) { handled = false; break; }
          seekBy(-1);
          break;
        case 'ArrowRight':
          if (!event.shiftKey) { handled = false; break; }
          seekBy(1);
          break;
        case ',': seekFrame(-1); break;
        case '.': seekFrame(1); break;
        case 'PageUp': seekBy(-30); break;
        case 'PageDown': seekBy(30); break;
        case 'Home': seekBy(-(Number(video.currentTime) || 0)); break;
        case 'End': seekBy(mediaDuration(video) - (Number(video.currentTime) || 0)); break;
        case 'a': case 'A': case 'i': case 'I':
          armLoopStart(Number(video.currentTime) || 0);
          break;
        case 'b': case 'B': case 'o': case 'O':
          setLoopEndAt(Number(video.currentTime) || 0);
          break;
        case 'x': case 'X':
          if (loop || loopArmed !== null) clearLoop();
          else handled = false;
          break;
        default: handled = false;
      }
      if (!handled) return;
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    }

    // ---- Wiring ----
    const passive = { passive: true };
    listen(video, 'loadedmetadata', onLoadedMetadata);
    listen(video, 'durationchange', onDurationChange);
    listen(video, 'timeupdate', onTimeUpdate);
    listen(video, 'progress', onProgress);
    listen(video, 'play', onPlay);
    listen(video, 'playing', onProgress);
    listen(video, 'seeking', onSeeking);
    listen(video, 'seeked', onSeeked);
    listen(video, 'pause', onPause);
    listen(video, 'ended', onEnded);
    listen(video, 'emptied', onEmptied);
    listen(video, 'destroyed', () => teardown());
    listen(input, 'input', scheduleFills);
    listen(input, 'change', scheduleFills);

    listen(progress, 'pointerenter', onPointerEnter, passive);
    listen(progress, 'pointermove', onPointerMove, passive);
    listen(progress, 'pointerdown', onPointerDown, passive);
    listen(progress, 'pointerleave', onPointerLeave, passive);
    listen(window, 'pointerup', endScrub, passive);
    listen(window, 'pointercancel', endScrub, passive);
    listen(window, 'pointermove', onWindowLoopMove, passive);
    listen(window, 'pointerup', finishLoopDrag, passive);
    listen(window, 'pointercancel', finishLoopDrag, passive);
    listen(window, 'blur', () => {
      scrubbing = false;
      pointerInside = false;
      progress.classList.remove('is-scrubbing');
      finishLoopDrag();
      hideHover();
    });
    listen(container, 'keydown', onKeyDown, true);
    listen(window, 'pagehide', persistNow);
    listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') persistNow();
    });

    // Hydrate before the first paint so a saved watched band and resume pill
    // are there as soon as metadata arrives.
    duration = mediaDuration(video);
    if (video.readyState >= 1) onLoadedMetadata();
    else { renderLoop(); scheduleFills(); }

    // ---- Teardown ----
    function teardown() {
      if (destroyed) return;
      persistNow();
      destroyed = true;
      if (rafFill) { window.cancelAnimationFrame(rafFill); rafFill = 0; }
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
      if (toastTimer) { clearTimeout(toastTimer); toastTimer = 0; }
      stopLoopTicker();
      loop = null;
      loopArmed = null;
      loopDragging = null;
      loopTipFor = null;
      generation++;
      inFlight = null;
      desired = null;
      cleanups.splice(0).forEach(off => { try { off(); } catch { /* noop */ } });
      previewCache.clear();
      if (probe) {
        try {
          probe.pause();
          probe.removeAttribute('src');
          probe.load();
        } catch { /* gone */ }
        if (probe.parentNode) probe.parentNode.removeChild(probe);
        probe = null;
      }
      if (surface.parentNode) surface.parentNode.removeChild(surface);
      if (preview.parentNode) preview.parentNode.removeChild(preview);
      if (chaptersBox.parentNode) chaptersBox.parentNode.removeChild(chaptersBox);
      if (loopLayer.parentNode) loopLayer.parentNode.removeChild(loopLayer);
      if (loopTip.parentNode) loopTip.parentNode.removeChild(loopTip);
      if (loopButton && loopButton.parentNode) loopButton.parentNode.removeChild(loopButton);
      if (loopToast.parentNode) loopToast.parentNode.removeChild(loopToast);
      if (resumePill && resumePill.parentNode) resumePill.parentNode.removeChild(resumePill);
      progress.classList.remove('mwp-tl', 'is-hovering', 'is-scrubbing', 'has-loop', 'is-loop-dragging');
      delete progress.dataset.mwpTimeline;
      containerControllers.delete(container);
    }

    const controller = { teardown };
    containerControllers.set(container, controller);
    return controller;
  }

  // ---------------------------------------------------------------------
  // Auto-discovery: SPA renders, Plyr construction, watch page
  // ---------------------------------------------------------------------
  function scan(root) {
    const scope = root && root.nodeType === 1 ? root : document;
    if (!scope.querySelectorAll) return;
    const containers = [];
    if (scope.matches && scope.matches('.plyr')) containers.push(scope);
    const found = scope.querySelectorAll('.plyr');
    for (let i = 0; i < found.length; i++) containers.push(found[i]);
    for (let i = 0; i < containers.length; i++) enhanceContainer(containers[i]);
  }

  function attach(target) {
    if (!target) { scan(document); return; }
    if (target.nodeType === 1) {
      if (target.matches && target.matches('video')) {
        const container = target.closest('.plyr');
        if (container) enhanceContainer(container);
        return;
      }
      scan(target);
      return;
    }
    if (target.media && target.media.nodeType === 1) {
      const container = target.media.closest('.plyr');
      if (container) enhanceContainer(container);
      return;
    }
    scan(document);
  }

  function cleanupRemoved(node) {
    if (!node || node.nodeType !== 1) return;
    const containers = [];
    if (node.matches && node.matches('.plyr')) containers.push(node);
    if (node.querySelectorAll) {
      const nested = node.querySelectorAll('.plyr');
      for (let i = 0; i < nested.length; i++) containers.push(nested[i]);
    }
    for (let i = 0; i < containers.length; i++) {
      const controller = containerControllers.get(containers[i]);
      if (controller) controller.teardown();
    }
  }

  let observer = null;
  let scanQueued = false;
  function queueScan() {
    if (scanQueued) return;
    scanQueued = true;
    const run = () => {
      scanQueued = false;
      scan(document);
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else window.setTimeout(run, 32);
  }

  function startObserver() {
    const target = document.documentElement;
    if (!target || observer || typeof MutationObserver !== 'function') return;
    observer = new MutationObserver(mutations => {
      let needScan = false;
      for (let i = 0; i < mutations.length; i++) {
        const mutation = mutations[i];
        if (mutation.type !== 'childList') continue;
        for (let j = 0; j < mutation.addedNodes.length; j++) {
          const node = mutation.addedNodes[j];
          if (!node || node.nodeType !== 1) continue;
          if ((node.matches && node.matches('.plyr, .plyr__controls, [data-plyr="seek"]'))
            || (node.querySelector && node.querySelector('.plyr, [data-plyr="seek"]'))) {
            needScan = true;
            break;
          }
        }
        for (let k = 0; k < mutation.removedNodes.length; k++) {
          cleanupRemoved(mutation.removedNodes[k]);
        }
        if (needScan) break;
      }
      if (needScan) queueScan();
    });
    observer.observe(target, { childList: true, subtree: true });
  }

  function start() {
    startObserver();
    scan(document);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
  window.addEventListener('load', () => scan(document), { once: true });

  window.MewTimeline = {
    __mewpocket: true,
    attach,
    scan,
  };
})();
