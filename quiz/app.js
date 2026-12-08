'use strict';
(() => {
  /* ---------- helpers ---------- */
  const $ = (s, el = document) => el.querySelector(s);
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : String(kid));
    }
    return el;
  }

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
    },
    set(key, val) {
      try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* private mode etc. */ }
    },
  };

  /* ---------- state ---------- */
  const KEY_QUIZ = 'ntc.quiz.v1';
  const KEY_DECK = 'ntc.deck.v1';

  const defaultQuiz = () => ({ version: 1, title: 'Music Quiz', clips: [3, 7, 15, 25], songsPerSlide: 5, songs: [] });
  const newDeck = () => ({ slide: 0, played: {} });

  function normalizeQuiz(q) {
    const d = defaultQuiz();
    if (!q || typeof q !== 'object') return d;
    const clips = Array.isArray(q.clips) ? q.clips.map(Number).filter((n) => n > 0 && n <= 30) : [];
    const songs = Array.isArray(q.songs)
      ? q.songs.filter((s) => s && s.id).map((s) => ({
        id: Number(s.id), title: String(s.title || ''), artist: String(s.artist || ''),
        album: String(s.album || ''), cover: String(s.cover || ''),
      }))
      : [];
    return {
      version: 1,
      title: String(q.title || d.title),
      clips: clips.length ? clips : d.clips,
      songsPerSlide: clamp(Number(q.songsPerSlide) || d.songsPerSlide, 1, 10),
      songs: songs.filter((s, i) => songs.findIndex((o) => o.id === s.id) === i),
    };
  }

  let quiz = normalizeQuiz(store.get(KEY_QUIZ, null));
  let deck = Object.assign(newDeck(), store.get(KEY_DECK, {}));
  const saveQuiz = () => { store.set(KEY_QUIZ, quiz); $('#brand-title').textContent = quiz.title || 'Name That Clip'; };
  const saveDeck = () => store.set(KEY_DECK, deck);

  const pointsFor = (clipIdx) => quiz.clips.length - clipIdx;
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  function songSlides() {
    const out = [];
    for (let i = 0; i < quiz.songs.length; i += quiz.songsPerSlide) out.push(quiz.songs.slice(i, i + quiz.songsPerSlide));
    return out;
  }
  // song slides + one answers slide at the end
  const slideCount = () => (quiz.songs.length ? songSlides().length + 1 : 0);

  /* ---------- audio ---------- */
  const audio = {
    ctx: null,
    buffers: new Map(),
    pending: new Map(),
    status: new Map(), // id -> 'loading' | 'ready' | 'error'
    current: null, // { songId, clip, src, gain, t0, dur, span }
    token: 0,
    lastPos: new Map(),

    context() {
      if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      return this.ctx;
    },

    setStatus(id, st) { this.status.set(id, st); onAudioChange(); },

    load(song) {
      if (this.buffers.has(song.id)) return Promise.resolve(this.buffers.get(song.id));
      if (this.pending.has(song.id)) return this.pending.get(song.id);
      const p = (async () => {
        this.setStatus(song.id, 'loading');
        // Preview URLs are signed and expire after ~15 minutes, so always ask for a fresh one.
        const t = await Deezer.track(song.id);
        if (!t || !t.preview) throw new Error('Deezer has no preview for this track');
        const res = await fetch(t.preview);
        if (!res.ok) throw new Error(`Preview download failed (${res.status})`);
        const buf = await this.context().decodeAudioData(await res.arrayBuffer());
        this.buffers.set(song.id, buf);
        this.setStatus(song.id, 'ready');
        return buf;
      })()
        .catch((err) => { this.setStatus(song.id, 'error'); throw err; })
        .finally(() => this.pending.delete(song.id));
      this.pending.set(song.id, p);
      return p;
    },

    /**
     * Plays the first `seconds` of the preview and stops exactly there (sample-accurate).
     * seconds = null plays the whole preview. `span` is the length the progress bar represents.
     */
    async play(song, seconds, clip, span) {
      this.stop();
      const token = ++this.token;
      const ctx = this.context();
      if (ctx.state !== 'running') await ctx.resume();
      const buf = await this.load(song);
      if (token !== this.token) return; // another play/stop happened while loading
      const dur = Math.min(seconds ?? buf.duration, buf.duration);
      const src = ctx.createBufferSource();
      const gain = ctx.createGain();
      src.buffer = buf;
      src.connect(gain).connect(ctx.destination);
      const t0 = ctx.currentTime + 0.03;
      const fade = Math.min(0.05, dur / 4); // tiny fade so the cut doesn't click; ends exactly at the mark
      gain.gain.setValueAtTime(1, t0);
      gain.gain.setValueAtTime(1, t0 + dur - fade);
      gain.gain.linearRampToValueAtTime(0, t0 + dur);
      src.start(t0, 0, dur);
      this.current = { songId: song.id, clip, src, gain, t0, dur, span: span || dur };
      src.onended = () => {
        if (this.current && this.current.src === src) {
          this.lastPos.set(song.id, Math.min(dur, ctx.currentTime - t0));
          this.current = null;
          onAudioChange();
        }
      };
      onAudioChange();
      startTicker();
    },

    stop() {
      this.token++;
      const cur = this.current;
      if (!cur) return;
      this.current = null;
      const now = this.ctx.currentTime;
      this.lastPos.set(cur.songId, clamp(now - cur.t0, 0, cur.dur));
      try {
        cur.gain.gain.cancelScheduledValues(now);
        cur.gain.gain.setValueAtTime(cur.gain.gain.value, now);
        cur.gain.gain.linearRampToValueAtTime(0, now + 0.04);
        cur.src.stop(now + 0.05);
      } catch { /* already stopped */ }
      onAudioChange();
    },

    elapsed() {
      const c = this.current;
      return c ? clamp(this.ctx.currentTime - c.t0, 0, c.dur) : 0;
    },
  };

  let ticking = false;
  function startTicker() {
    if (ticking) return;
    ticking = true;
    const frame = () => {
      const c = audio.current;
      if (c) updateProgress(c.songId, audio.elapsed(), c.span);
      if (c) requestAnimationFrame(frame); else ticking = false;
    };
    requestAnimationFrame(frame);
  }

  async function loadAll() {
    const songs = quiz.songs.filter((s) => !audio.buffers.has(s.id));
    if (!songs.length) { setLoadStatus(null); return; }
    let done = 0; let failed = 0;
    const total = songs.length;
    const queue = songs.slice();
    setLoadStatus(`Loading audio 0/${total}`);
    const worker = async () => {
      while (queue.length) {
        const s = queue.shift();
        try { await audio.load(s); } catch { failed++; }
        done++;
        setLoadStatus(`Loading audio ${done}/${total}`);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (failed) setLoadStatus(`${plural(failed, 'song')} failed to load. Click a clip to retry.`, 'error');
    else { setLoadStatus('Audio ready', 'ok'); setTimeout(() => setLoadStatus(null), 2500); }
  }

  function setLoadStatus(text, kind) {
    const el = $('#load-status');
    el.hidden = !text;
    el.textContent = text || '';
    el.className = `load-status ${kind || ''}`;
  }

  /* ---------- routing ---------- */
  const views = ['setup', 'play'];
  function currentView() {
    const v = location.hash.replace('#', '');
    return views.includes(v) ? v : 'setup';
  }
  function route() {
    const v = currentView();
    for (const name of views) $(`#view-${name}`).hidden = name !== v;
    document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('active', a.dataset.view === v));
    audio.stop();
    if (v === 'setup') renderSetup();
    if (v === 'play') { renderPlay(); loadAll(); }
  }
  window.addEventListener('hashchange', route);

  /* ---------- setup view ---------- */
  const altCache = new Map(); // songId -> [song alternatives], session only

  function clipsHint() {
    return quiz.clips.map((s, i) => `${plural(pointsFor(i), 'pt')} → ${s} s`).join(' · ');
  }

  function renderSetup() {
    $('#f-title').value = quiz.title;
    $('#f-clips').value = quiz.clips.join(', ');
    $('#clips-hint').textContent = clipsHint();
    $('#clips-hint').classList.remove('error');
    $('#f-per-slide').value = quiz.songsPerSlide;
    renderSongList();
  }

  function renderSongList() {
    const list = $('#song-list');
    const n = quiz.songs.length;
    $('#song-count').textContent = n
      ? `${n} · ${plural(Math.ceil(n / quiz.songsPerSlide), 'slide')} + answers`
      : '';
    list.replaceChildren(...quiz.songs.map((song, i) => {
      const alts = altCache.get(song.id);
      const playing = audio.current && audio.current.songId === song.id;
      return h('li', { class: 'song-item' },
        h('span', { class: 'num' }, i + 1),
        song.cover ? h('img', { class: 'cover', src: song.cover, alt: '' }) : h('span', { class: 'cover' }),
        h('div', { class: 'meta' },
          h('div', { class: 't' }, song.title),
          h('div', { class: 'a' }, song.artist, song.album ? ` · ${song.album}` : '')),
        alts && alts.length > 1
          ? h('select', {
            'aria-label': 'Other matches',
            onchange: (e) => replaceSong(i, alts[Number(e.target.value)], alts),
          }, alts.map((a, j) => h('option', { value: String(j), selected: a.id === song.id },
            `${a.artist} — ${a.title}${a.album ? ` (${a.album})` : ''}`)))
          : null,
        h('button', {
          class: `icon ${playing ? 'on' : ''}`, type: 'button', title: 'Play the longest clip',
          onclick: () => (playing ? audio.stop() : audio.play(song, Math.max(...quiz.clips), null).catch(showError)),
        }, playing ? '■' : '▶'),
        h('button', { class: 'icon', type: 'button', title: 'Move up', disabled: i === 0, onclick: () => moveSong(i, -1) }, '↑'),
        h('button', { class: 'icon', type: 'button', title: 'Move down', disabled: i === n - 1, onclick: () => moveSong(i, 1) }, '↓'),
        h('button', { class: 'icon danger', type: 'button', title: 'Remove', onclick: () => removeSong(i) }, '✕'));
    }));
  }

  function replaceSong(i, song, alts) {
    if (quiz.songs.some((s, j) => j !== i && s.id === song.id)) { showError(new Error('That track is already in the quiz')); renderSongList(); return; }
    audio.stop();
    quiz.songs[i] = song;
    altCache.set(song.id, alts);
    saveQuiz(); renderSongList();
  }
  function moveSong(i, d) {
    const j = i + d;
    [quiz.songs[i], quiz.songs[j]] = [quiz.songs[j], quiz.songs[i]];
    saveQuiz(); renderSongList();
  }
  function removeSong(i) {
    audio.stop();
    quiz.songs.splice(i, 1);
    saveQuiz(); renderSongList();
  }

  async function findSongs() {
    const box = $('#f-songs');
    const lines = box.value.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!lines.length) return;
    const btn = $('#btn-find');
    const status = $('#find-status');
    btn.disabled = true;
    const unmatched = [];
    let added = 0; let dupes = 0; let lastErr = null;
    for (let i = 0; i < lines.length; i++) {
      status.textContent = `Searching ${i + 1}/${lines.length}…`;
      try {
        const alts = (await Deezer.search(lines[i])).map(Deezer.toSong);
        if (!alts.length) { unmatched.push(lines[i]); continue; }
        if (quiz.songs.some((s) => s.id === alts[0].id)) { dupes++; continue; }
        quiz.songs.push(alts[0]);
        altCache.set(alts[0].id, alts);
        added++;
        saveQuiz(); renderSongList();
      } catch (err) {
        unmatched.push(lines[i]);
        lastErr = err;
      }
    }
    box.value = unmatched.join('\n');
    btn.disabled = false;
    const msg = [`Added ${added}.`];
    if (dupes) msg.push(`${dupes} already in the list.`);
    if (unmatched.length) msg.push(`${unmatched.length} not found (left in the box, so you can reword them).`);
    if (lastErr) msg.push(`Error: ${lastErr.message}`);
    status.textContent = msg.join(' ');
  }

  function bindSetup() {
    $('#f-title').addEventListener('input', (e) => { quiz.title = e.target.value; saveQuiz(); });
    $('#f-clips').addEventListener('input', (e) => {
      const nums = e.target.value.split(/[,\s]+/).filter(Boolean).map(Number);
      const hint = $('#clips-hint');
      const ok = nums.length >= 1 && nums.length <= 8 && nums.every((n, i) => n > 0 && n <= 30 && (i === 0 || n > nums[i - 1]));
      if (!ok) {
        hint.textContent = 'Use increasing numbers between 0 and 30 (previews are 30 s long), e.g. 3, 7, 15, 25';
        hint.classList.add('error');
        return;
      }
      quiz.clips = nums;
      hint.textContent = clipsHint();
      hint.classList.remove('error');
      saveQuiz();
    });
    $('#f-per-slide').addEventListener('input', (e) => {
      const n = Number(e.target.value);
      if (n >= 1 && n <= 10) { quiz.songsPerSlide = Math.round(n); saveQuiz(); renderSongList(); }
    });
    $('#btn-find').addEventListener('click', findSongs);
    $('#f-songs').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); findSongs(); }
    });
    $('#btn-shuffle').addEventListener('click', () => {
      const a = quiz.songs;
      for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
      saveQuiz(); renderSongList();
    });
    $('#btn-clear').addEventListener('click', () => {
      if (!quiz.songs.length || !confirm('Remove all songs from this quiz?')) return;
      audio.stop(); quiz.songs = []; saveQuiz(); renderSongList();
    });
    $('#btn-export').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(quiz, null, 2)], { type: 'application/json' });
      const a = h('a', { href: URL.createObjectURL(blob), download: `${(quiz.title || 'quiz').replace(/[^\w-]+/g, '-').toLowerCase()}.json` });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    $('#btn-import').addEventListener('click', () => $('#file-import').click());
    $('#file-import').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (!Array.isArray(data.songs)) throw new Error('This file has no "songs" list');
        if (quiz.songs.length && !confirm(`Replace the current quiz with “${data.title || file.name}”?`)) return;
        audio.stop();
        quiz = normalizeQuiz(data);
        deck = newDeck();
        saveQuiz(); saveDeck(); renderSetup();
      } catch (err) {
        showError(new Error(`Could not import: ${err.message}`));
      }
    });
    $('#btn-start').addEventListener('click', () => {
      if (!quiz.songs.length) { showError(new Error('Add some songs first')); return; }
      audio.context().resume(); // unlock audio with this click
      deck = newDeck(); // fresh run: slide 1, no clips marked as played
      saveDeck();
      if (location.hash === '#play') route(); else location.hash = '#play';
    });
  }

  /* ---------- play view ---------- */
  function renderPlay() {
    const all = songSlides();
    const slideEl = $('#slide');
    if (!all.length) {
      $('#slide-label').textContent = '';
      slideEl.className = 'slide';
      slideEl.replaceChildren(h('div', { class: 'empty' }, 'No songs yet. ', h('a', { href: '#setup' }, 'Add some in Setup.')));
      return;
    }
    const total = slideCount();
    deck.slide = clamp(deck.slide, 0, total - 1);
    const isAnswers = deck.slide === all.length;
    $('#slide-label').textContent = isAnswers ? 'Answers' : `Slide ${deck.slide + 1} / ${all.length}`;
    $('#btn-prev').disabled = deck.slide === 0;
    $('#btn-next').disabled = isAnswers;
    $('#btn-next').textContent = deck.slide === all.length - 1 ? 'Answers →' : '→';

    if (isAnswers) {
      slideEl.className = 'slide answers';
      slideEl.replaceChildren(...quiz.songs.map((song, i) => answerCard(song, i)));
      return;
    }
    const start = deck.slide * quiz.songsPerSlide;
    slideEl.className = 'slide';
    slideEl.style.setProperty('--rows', all[deck.slide].length);
    slideEl.replaceChildren(...all[deck.slide].map((song, j) => songCard(song, start + j)));
  }

  function statusText(st) {
    if (st === 'error') return 'Audio failed, click to retry';
    if (st === 'loading') return 'Loading…';
    return ' ';
  }

  function songCard(song, idx) {
    const played = deck.played[song.id] ?? -1;
    const st = audio.status.get(song.id);
    const cur = audio.current && audio.current.songId === song.id ? audio.current : null;
    const maxClip = Math.max(...quiz.clips);
    const pos = cur ? audio.elapsed() : (audio.lastPos.get(song.id) || 0);

    return h('div', { class: `song st-${st || 'none'}`, 'data-id': song.id },
      h('div', { class: 'song-head' },
        h('div', { class: 'song-num' }, idx + 1),
        h('div', { class: 'song-meta' },
          h('div', { class: 't' }, `Song ${idx + 1}`),
          h('div', { class: 'a' }, statusText(st)))),

      h('div', { class: 'song-play' },
        h('div', { class: 'clips' }, quiz.clips.map((sec, c) => {
          const pts = pointsFor(c);
          const isPlaying = cur && cur.clip === c;
          return h('button', {
            type: 'button',
            class: `clip lvl-${clamp(quiz.clips.length - 1 - c, 0, 3)} ${c <= played ? 'played' : ''} ${isPlaying ? 'playing' : ''}`,
            onclick: () => playClip(song, c),
            title: isPlaying ? 'Stop' : `Play the first ${sec} seconds`,
          }, h('span', { class: 'pts' }, plural(pts, 'pt')), h('span', { class: 'sec' }, isPlaying ? '■ stop' : `${sec} s`));
        })),
        h('div', { class: 'progress', 'aria-hidden': 'true' },
          h('div', { class: 'bar', style: `width:${(clamp(pos / maxClip, 0, 1) * 100).toFixed(2)}%` }),
          quiz.clips.map((sec) => h('i', { class: 'tick', style: `left:${(sec / maxClip) * 100}%` })),
          h('span', { class: 'time' }, pos ? `${pos.toFixed(1)} s` : ''))));
  }

  function answerCard(song, idx) {
    const st = audio.status.get(song.id);
    const cur = audio.current && audio.current.songId === song.id ? audio.current : null;
    const pos = cur ? audio.elapsed() : 0;
    return h('div', { class: `answer st-${st || 'none'} ${cur ? 'is-playing' : ''}`, 'data-id': song.id },
      h('div', { class: 'answer-num' }, idx + 1),
      song.cover ? h('img', { class: 'cover', src: song.cover, alt: '' }) : h('div', { class: 'cover' }),
      h('div', { class: 'answer-meta' },
        h('div', { class: 't' }, song.title),
        h('div', { class: 'a' }, song.artist),
        h('div', { class: 'progress', 'aria-hidden': 'true' },
          h('div', { class: 'bar', style: `width:${cur ? (clamp(pos / cur.span, 0, 1) * 100).toFixed(2) : 0}%` }),
          h('span', { class: 'time' }, ''))),
      h('button', {
        type: 'button',
        class: `play-btn ${cur ? 'on' : ''}`,
        title: cur ? 'Stop' : st === 'error' ? 'Audio failed, click to retry' : 'Play the 30 s preview',
        'aria-label': cur ? `Stop ${song.title}` : `Play ${song.title}`,
        onclick: () => (cur ? audio.stop() : audio.play(song, null, null).catch(showError)),
      }, cur ? '■' : '▶'));
  }

  function playClip(song, c) {
    const cur = audio.current;
    if (cur && cur.songId === song.id && cur.clip === c) { audio.stop(); return; }
    deck.played[song.id] = Math.max(deck.played[song.id] ?? -1, c);
    saveDeck();
    audio.play(song, quiz.clips[c], c, Math.max(...quiz.clips)).catch(showError);
    renderPlay();
  }

  function updateProgress(songId, pos, span) {
    const card = document.querySelector(`[data-id="${songId}"]`);
    if (!card) return;
    card.querySelector('.bar').style.width = `${(clamp(pos / span, 0, 1) * 100).toFixed(2)}%`;
    card.querySelector('.time').textContent = `${pos.toFixed(1)} s`;
  }

  function onAudioChange() {
    const v = currentView();
    if (v === 'play') renderPlay();
    if (v === 'setup') renderSongList();
  }

  function goSlide(d) {
    const n = slideCount();
    const next = clamp(deck.slide + d, 0, Math.max(0, n - 1));
    if (next === deck.slide) return;
    audio.stop();
    deck.slide = next;
    saveDeck(); renderPlay();
  }

  /* ---------- errors ---------- */
  let toastTimer;
  function showError(err) {
    let el = $('#toast');
    if (!el) { el = h('div', { id: 'toast', class: 'toast', role: 'alert' }); document.body.append(el); }
    el.textContent = err && err.message ? err.message : String(err);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 5000);
  }

  /* ---------- wiring ---------- */
  function bindPlay() {
    $('#btn-prev').addEventListener('click', () => goSlide(-1));
    $('#btn-next').addEventListener('click', () => goSlide(1));
    document.addEventListener('keydown', (e) => {
      if (e.target.closest('input, textarea, select')) return;
      if (e.key === 'Escape') audio.stop();
      if (currentView() !== 'play') return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); goSlide(1); }
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); goSlide(-1); }
    });
  }

  try { localStorage.removeItem('ntc.game.v1'); } catch { /* old scoring state */ }
  saveQuiz();
  bindSetup();
  bindPlay();
  route();
})();
