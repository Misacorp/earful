'use strict';
(() => {
  /* ---------- config ---------- */
  const NAME = 'Earful';
  const CLIPS = [1, 3, 7, 15, 30]; // seconds unlocked per attempt
  const TRIES = CLIPS.length;
  const LAUNCH = [2026, 12, 8]; // local date of puzzle #1
  const STORE = 'earful.v1';
  const EMOJI = { skip: '⬛', wrong: '🟥', artist: '🟨', right: '🟩', empty: '⬜' };

  /* ---------- helpers ---------- */
  const $ = (s) => document.querySelector(s);
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
    return el;
  }
  const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ').replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();
  // Any version counts: ignore (feat. …), (Live …), (Remastered), " - Radio Edit" and the like.
  const normTitle = (s) => norm(String(s || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\s+-\s+.*$/, '')) ||
    norm(s);
  const sameArtist = (a, b) => {
    const x = norm(a); const y = norm(b);
    return !!x && !!y && (x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `));
  };

  function dayNumber(d = new Date()) {
    const a = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    const b = Date.UTC(LAUNCH[0], LAUNCH[1] - 1, LAUNCH[2]);
    return Math.max(1, Math.floor((a - b) / 86400000) + 1);
  }

  function decodeSongs() {
    const b64 = String(window.EARFUL_SONGS || '').split('').reverse().join('');
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  /* ---------- state ---------- */
  function load() {
    try { const v = JSON.parse(localStorage.getItem(STORE)); if (v && v.days) return v; } catch { /* ignore */ }
    return { v: 1, days: {}, seenHelp: false };
  }
  let hadSavedData = false;
  try { hadSavedData = localStorage.getItem(STORE) !== null; } catch { /* storage blocked */ }
  const data = load();
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(data)); } catch { /* private mode */ } };

  const SONGS = decodeSongs();
  const today = dayNumber();
  const [songId, songArtist, songTitle] = SONGS[(today - 1) % SONGS.length];
  const day = data.days[today] || (data.days[today] = { guesses: [], status: 'playing' });

  const answer = { id: songId, artist: songArtist, title: songTitle, dzArtist: '', dzTitle: '', cover: '', link: '', preview: '' };
  const done = () => day.status !== 'playing';
  const unlocked = () => (done() ? 30 : CLIPS[clamp(day.guesses.length, 0, TRIES - 1)]);

  /* ---------- audio ---------- */
  // Volume 0–100, persisted. Squared so the slider feels even to the ear (50% ≈ -12 dB).
  if (typeof data.volume !== 'number') data.volume = 50;
  // Remember, once, whether this player was here before the volume control shipped.
  // Returning players get the easter-egg volume control by default; new players get the plain slider.
  if (!data.volumeUi) { data.volumeUi = hadSavedData ? 'fancy' : 'classic'; save(); }
  const gainFor = (v) => (clamp(v, 0, 100) / 100) ** 2;

  const audio = {
    ctx: null, master: null, buffer: null, cur: null, raf: 0,
    context() {
      if (!this.ctx) {
        // iOS mutes Web Audio when the ring/silent switch is off unless the session is "playback".
        try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* unsupported */ }
        this.ctx = new (window.AudioContext || window.webkitAudioContext)();
        this.master = this.ctx.createGain();
        this.master.gain.value = gainFor(data.volume);
        this.master.connect(this.ctx.destination);
      }
      return this.ctx;
    },
    setVolume(v) {
      if (this.master) this.master.gain.setTargetAtTime(gainFor(v), this.ctx.currentTime, 0.02);
    },
    async play(seconds) {
      this.stop();
      const ctx = this.context();
      if (ctx.state !== 'running') await ctx.resume();
      const dur = Math.min(seconds, this.buffer.duration);
      const src = ctx.createBufferSource();
      const gain = ctx.createGain();
      src.buffer = this.buffer;
      src.connect(gain).connect(this.master);
      const t0 = ctx.currentTime + 0.03;
      const fade = Math.min(0.05, dur / 4); // tiny fade so the cut doesn't click; ends exactly at the mark
      gain.gain.setValueAtTime(1, t0);
      gain.gain.setValueAtTime(1, t0 + dur - fade);
      gain.gain.linearRampToValueAtTime(0, t0 + dur);
      src.start(t0, 0, dur);
      this.cur = { src, gain, t0, dur };
      src.onended = () => { if (this.cur && this.cur.src === src) { this.cur = null; onAudio(); } };
      onAudio();
      const tick = () => { if (!this.cur) return; drawPlayhead(this.elapsed()); this.raf = requestAnimationFrame(tick); };
      tick();
    },
    stop() {
      const c = this.cur;
      if (!c) return;
      this.cur = null;
      const now = this.ctx.currentTime;
      try {
        c.gain.gain.cancelScheduledValues(now);
        c.gain.gain.setValueAtTime(c.gain.gain.value, now);
        c.gain.gain.linearRampToValueAtTime(0, now + 0.04);
        c.src.stop(now + 0.05);
      } catch { /* already stopped */ }
      onAudio();
    },
    elapsed() { return this.cur ? clamp(this.ctx.currentTime - this.cur.t0, 0, this.cur.dur) : 0; },
  };

  async function loadSong() {
    let t = null;
    try { t = await Deezer.track(songId); } catch { /* fall back below */ }
    if (!t || !t.preview || t.readable === false) {
      // The stored track vanished or isn't playable here: find another version of the same song.
      const found = (await Deezer.search(`${songArtist} - ${songTitle}`)).find((r) => sameArtist(r.artist.name, songArtist));
      if (!found) throw new Error("Today's song isn't available from Deezer right now.");
      t = found;
    }
    answer.id = t.id;
    answer.dzArtist = t.artist ? t.artist.name : '';
    answer.dzTitle = t.title || '';
    answer.cover = t.album ? (t.album.cover_big || t.album.cover_medium || '') : '';
    answer.link = t.link || `https://www.deezer.com/track/${t.id}`;
    const res = await fetch(t.preview);
    if (!res.ok) throw new Error(`Couldn't download the song (${res.status}).`);
    audio.buffer = await audio.context().decodeAudioData(await res.arrayBuffer());
  }

  /* ---------- judging ---------- */
  function judge(g) {
    if (g.id === answer.id || g.id === songId) return 'right';
    const artistOk = sameArtist(g.artist, songArtist) || sameArtist(g.artist, answer.dzArtist);
    const t = normTitle(g.title);
    const titleOk = !!t && (t === normTitle(songTitle) || t === normTitle(answer.dzTitle));
    if (artistOk && titleOk) return 'right';
    return artistOk ? 'artist' : 'wrong';
  }

  function addGuess(entry) {
    if (done()) return;
    day.guesses.push(entry);
    if (entry.kind === 'right') day.status = 'won';
    else if (day.guesses.length >= TRIES) day.status = 'lost';
    save();
    audio.stop();
    selected = null;
    $('#guess-input').value = '';
    closeSuggestions();
    render();
    if (done()) setTimeout(() => openStats(), 1600);
  }

  /* ---------- rendering ---------- */
  function render() {
    $('#day-label').textContent = `#${today} · ${new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}`;

    $('#attempts').replaceChildren(...Array.from({ length: TRIES }, (_, i) => {
      const g = day.guesses[i];
      const current = !done() && i === day.guesses.length;
      if (!g) return h('li', { class: `attempt empty ${current ? 'current' : ''}` }, h('span', { class: 'sec' }, `${CLIPS[i]} s`));
      const label = g.kind === 'skip' ? 'Skipped' : g.text;
      const note = { skip: '', wrong: '', artist: 'right artist', right: '' }[g.kind];
      return h('li', { class: `attempt ${g.kind}` },
        h('span', { class: 'mark', 'aria-hidden': 'true' }, { skip: '–', wrong: '✕', artist: '≈', right: '✓' }[g.kind]),
        h('span', { class: 'text' }, label),
        note ? h('span', { class: 'note' }, note) : null);
    }));

    const u = unlocked();
    $('#unlocked').style.width = `${(u / 30) * 100}%`;
    $('#track').replaceChildren($('#unlocked'), $('#playhead'), ...CLIPS.slice(0, -1).map((s) => h('i', { class: `tick ${s < u ? 'passed' : ''}`, style: `left:${(s / 30) * 100}%` })));
    drawPlayhead(audio.elapsed());

    const ready = !!audio.buffer;
    $('#btn-play').disabled = !ready;
    $('#btn-play').classList.toggle('playing', !!audio.cur);
    $('#btn-play').setAttribute('aria-label', audio.cur ? 'Stop' : `Play ${u} seconds`);
    if (ready) $('#play-label').textContent = audio.cur ? 'Playing…' : done() ? 'Play the full 30 seconds' : `Play ${u === 1 ? 'the first second' : `the first ${u} seconds`}`;

    const playing = !done();
    $('#guess-area').hidden = !playing;
    $('#guess-input').disabled = !ready || !playing;
    $('#btn-submit').disabled = !selected;
    const next = CLIPS[day.guesses.length + 1];
    $('#btn-skip').disabled = !ready || !playing;
    $('#btn-skip').textContent = next ? `Skip (+${next - u} s)` : 'Give up';

    renderResult();
  }

  function drawPlayhead(pos) {
    $('#playhead').style.width = `${(pos / 30) * 100}%`;
    $('#time-now').textContent = audio.cur ? `${pos.toFixed(1)} s` : '';
  }

  function renderResult() {
    const el = $('#result');
    el.hidden = !done();
    if (!done()) return;
    const won = day.status === 'won';
    const n = day.guesses.length;
    el.replaceChildren(
      h('p', { class: 'verdict' }, won ? ['Got it in ', h('b', {}, `${n}/${TRIES}`), n === 1 ? '. One second! Show-off.' : '!'] : 'Out of guesses. Here it was:'),
      h('div', { class: 'answer' },
        answer.cover ? h('img', { src: answer.cover, alt: '', class: 'cover' }) : h('div', { class: 'cover' }),
        h('div', { class: 'meta' },
          h('div', { class: 't' }, songTitle),
          h('div', { class: 'a' }, songArtist),
          answer.link ? h('a', { href: answer.link, target: '_blank', rel: 'noopener', class: 'dz' }, 'Listen on Deezer ↗') : null)),
      h('button', { class: 'btn primary wide share', type: 'button', onclick: share }, 'Share result'),
      h('p', { class: 'next' }, 'Next song in ', h('span', { class: 'countdown' }, countdown())));
  }

  function countdown() {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const s = Math.max(0, Math.floor((next - now) / 1000));
    const p = (x) => String(x).padStart(2, '0');
    return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
  }

  function onAudio() {
    $('#btn-play').classList.toggle('playing', !!audio.cur);
    render();
  }

  /* ---------- share ---------- */
  function shareText() {
    const won = day.status === 'won';
    const squares = Array.from({ length: TRIES }, (_, i) => (day.guesses[i] ? EMOJI[day.guesses[i].kind] : EMOJI.empty)).join('');
    const url = `${location.origin}${location.pathname.replace(/index\.html$/, '')}`;
    return `${NAME} #${today} ${won ? `${day.guesses.length}/${TRIES}` : `X/${TRIES}`}\n${won ? '🔊' : '🔇'} ${squares}\n${url}`;
  }
  async function share() {
    const text = shareText();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = h('textarea', { style: 'position:fixed;opacity:0' });
      ta.value = text;
      document.body.append(ta); ta.select();
      try { document.execCommand('copy'); } catch { /* ignore */ }
      ta.remove();
    }
    toast('Copied to clipboard');
  }

  /* ---------- stats ---------- */
  function stats() {
    const nums = Object.keys(data.days).map(Number).sort((a, b) => a - b);
    const finished = nums.filter((n) => data.days[n].status !== 'playing');
    const wins = finished.filter((n) => data.days[n].status === 'won');
    let cur = 0;
    for (let d = data.days[today] && data.days[today].status !== 'playing' ? today : today - 1; data.days[d] && data.days[d].status === 'won'; d--) cur++;
    let max = 0; let run = 0; let prev = null;
    for (const n of nums) {
      run = data.days[n].status === 'won' ? (prev === n - 1 ? run + 1 : 1) : 0;
      max = Math.max(max, run);
      prev = n;
    }
    const dist = Array.from({ length: TRIES }, (_, i) => wins.filter((n) => data.days[n].guesses.length === i + 1).length);
    const lost = finished.length - wins.length;
    return { played: finished.length, winPct: finished.length ? Math.round((wins.length / finished.length) * 100) : 0, cur, max, dist, lost };
  }

  function openStats() {
    const s = stats();
    $('#stat-grid').replaceChildren(...[[s.played, 'Played'], [s.winPct, 'Win %'], [s.cur, 'Streak'], [s.max, 'Best streak']]
      .map(([v, l]) => h('div', { class: 'stat' }, h('b', {}, v), h('span', {}, l))));
    const top = Math.max(1, ...s.dist, s.lost);
    const mine = day.status === 'won' ? day.guesses.length : day.status === 'lost' ? 'X' : null;
    const rows = [...s.dist.map((c, i) => [String(i + 1), c, `${CLIPS[i]} s`]), ['X', s.lost, 'missed']];
    $('#dist').replaceChildren(...rows.map(([k, c, sub]) => h('div', { class: `dist-row ${String(mine) === k ? 'mine' : ''}` },
      h('span', { class: 'k' }, k), h('span', { class: 'sub' }, sub),
      h('span', { class: 'bar-wrap' }, h('span', { class: 'bar', style: `width:${Math.max(6, (c / top) * 100)}%` }, c)))));
    $('#stats-foot').replaceChildren(done()
      ? h('button', { class: 'btn primary wide', type: 'button', onclick: share }, 'Share result')
      : h('p', { class: 'muted' }, "Finish today's song to share your result."));
    $('#dlg-stats').showModal();
  }

  /* ---------- search ---------- */
  let selected = null;
  let suggestions = [];
  let active = -1;
  let searchSeq = 0;
  let debounce;

  function closeSuggestions() {
    $('#suggestions').hidden = true;
    $('#guess-input').setAttribute('aria-expanded', 'false');
    suggestions = []; active = -1;
  }
  function showSuggestions(list) {
    suggestions = list; active = list.length ? 0 : -1;
    const ul = $('#suggestions');
    ul.replaceChildren(...(list.length ? list.map((s, i) => h('li', {
      role: 'option', id: `sug-${i}`, class: i === active ? 'active' : '', 'aria-selected': i === active ? 'true' : 'false',
      onmousedown: (e) => { e.preventDefault(); choose(i); },
    }, h('b', {}, s.title), h('span', {}, s.artist))) : [h('li', { class: 'none' }, 'No matches')]));
    ul.hidden = false;
    $('#guess-input').setAttribute('aria-expanded', 'true');
  }
  function highlight(i) {
    active = clamp(i, 0, suggestions.length - 1);
    [...$('#suggestions').children].forEach((li, j) => { li.classList.toggle('active', j === active); li.setAttribute('aria-selected', j === active ? 'true' : 'false'); });
    $('#guess-input').setAttribute('aria-activedescendant', `sug-${active}`);
    const li = $(`#sug-${active}`); if (li) li.scrollIntoView({ block: 'nearest' });
  }
  function choose(i) {
    const s = suggestions[i];
    if (!s) return;
    selected = s;
    $('#guess-input').value = `${s.artist} — ${s.title}`;
    closeSuggestions();
    render();
  }
  async function search(q) {
    const seq = ++searchSeq;
    try {
      const raw = await Deezer.search(q);
      if (seq !== searchSeq) return;
      const seen = new Set();
      const list = [];
      for (const t of raw) {
        const key = `${norm(t.artist.name)}|${normTitle(t.title)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({ id: t.id, artist: t.artist.name, title: t.title });
      }
      if (document.activeElement === $('#guess-input')) showSuggestions(list.slice(0, 7));
    } catch (err) {
      if (seq === searchSeq) toast(err.message);
    }
  }
  function submit() {
    if (!selected) return;
    const key = `${norm(selected.artist)}|${normTitle(selected.title)}`;
    if (day.guesses.some((g) => g.key === key)) { toast('You already guessed that one'); return; }
    addGuess({ kind: judge(selected), text: `${selected.artist} — ${selected.title}`, key });
  }

  /* ---------- volume ---------- */
  let volumeSaveTimer;
  function setVolume(v, { persist = true } = {}) {
    data.volume = Math.round(clamp(v, 0, 100));
    if (data.volume > 0) data.lastVolume = data.volume;
    audio.setVolume(data.volume);
    renderVolume();
    if (persist) { clearTimeout(volumeSaveTimer); volumeSaveTimer = setTimeout(save, 150); }
  }
  function renderVolume() {
    const v = data.volume;
    const slider = $('#volume-slider');
    if (Number(slider.value) !== v) slider.value = String(v);
    slider.style.setProperty('--fill', `${v}%`);
    slider.setAttribute('aria-valuetext', `${v}%`);
    $('#volume-val').textContent = `${v}%`;
    const vol = $('#volume');
    vol.classList.toggle('muted', v === 0);
    vol.classList.toggle('low', v > 0 && v < 50);
    $('#btn-mute').setAttribute('aria-label', v === 0 ? 'Unmute' : 'Mute');
    $('#sand-val').textContent = `${v}%`;
    $('#btn-sand').setAttribute('aria-label', `Volume ${v}%. Open the sand bucket`);
  }

  /* ---------- volume easter egg: the sand bucket ---------- */
  let sand = null;
  let sandLoading = null;
  function loadSand() {
    if (window.EarfulSand) return Promise.resolve();
    return sandLoading || (sandLoading = new Promise((resolve, reject) => {
      const s = h('script', { src: 'sand-volume.js' });
      s.onload = resolve;
      s.onerror = () => { sandLoading = null; reject(new Error("Couldn't load the sand bucket")); };
      document.head.append(s);
    }));
  }

  async function applyVolumeUi() {
    const fancy = data.volumeUi === 'fancy';
    for (const el of [$('#btn-mute'), $('#volume-slider'), $('#volume-val')]) el.hidden = fancy;
    $('#btn-sand').hidden = !fancy;
    if (fancy && !sand) {
      try { await loadSand(); } catch (err) { toast(err.message); return; }
      if (data.volumeUi !== 'fancy' || sand) return;
      sand = window.EarfulSand.mount({ volume: data.volume, onChange: (v) => setVolume(v) });
      attachToggleGestures(sand.el, sand.panel);
    } else if (!fancy && sand) {
      sand.destroy();
      sand = null;
    }
  }

  function toggleVolumeUi() {
    data.volumeUi = data.volumeUi === 'fancy' ? 'classic' : 'fancy';
    save();
    applyVolumeUi();
    toast(data.volumeUi === 'fancy' ? '🪣 Sand mode' : 'Back to the boring slider');
  }

  // Secret switch: five right-clicks in quick succession, or a 10-second press on touch screens.
  function attachToggleGestures(el, feedbackEl = el) {
    let clicks = [];
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const now = performance.now();
      clicks = clicks.filter((t) => now - t < 2500);
      clicks.push(now);
      if (clicks.length >= 5) { clicks = []; toggleVolumeUi(); }
    });
    let hold = null;
    const cancel = () => {
      if (!hold) return;
      clearTimeout(hold.timer);
      feedbackEl.classList.remove('holding');
      hold = null;
    };
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse') return;
      cancel();
      hold = { x: e.clientX, y: e.clientY, timer: setTimeout(() => { cancel(); toggleVolumeUi(); }, 10000) };
      feedbackEl.classList.add('holding');
    }, true);
    el.addEventListener('pointermove', (e) => {
      if (hold && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > 14) cancel();
    }, true);
    el.addEventListener('pointerup', cancel, true);
    el.addEventListener('pointercancel', cancel, true);
  }

  /* ---------- misc ---------- */
  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  function bind() {
    $('#btn-play').addEventListener('click', () => (audio.cur ? audio.stop() : audio.play(unlocked())));
    $('#btn-skip').addEventListener('click', () => addGuess({ kind: 'skip' }));
    $('#btn-submit').addEventListener('click', submit);
    $('#btn-help').addEventListener('click', () => $('#dlg-help').showModal());
    $('#btn-stats').addEventListener('click', openStats);
    $('#volume-slider').addEventListener('input', (e) => setVolume(Number(e.target.value)));
    $('#btn-mute').addEventListener('click', () => setVolume(data.volume > 0 ? 0 : (data.lastVolume || 50)));
    $('#btn-sand').addEventListener('click', () => { if (sand) sand.open(); });
    attachToggleGestures($('#volume'));

    const input = $('#guess-input');
    input.addEventListener('input', () => {
      selected = null; render();
      clearTimeout(debounce);
      const q = input.value.trim();
      if (q.length < 2) { closeSuggestions(); return; }
      debounce = setTimeout(() => search(q), 250);
    });
    input.addEventListener('keydown', (e) => {
      const open = !$('#suggestions').hidden && suggestions.length;
      if (e.key === 'ArrowDown' && open) { e.preventDefault(); highlight(active + 1); }
      else if (e.key === 'ArrowUp' && open) { e.preventDefault(); highlight(active - 1); }
      else if (e.key === 'Enter') { e.preventDefault(); if (open) choose(active); else submit(); }
      else if (e.key === 'Escape') closeSuggestions();
    });
    input.addEventListener('blur', () => setTimeout(closeSuggestions, 100));

    document.addEventListener('keydown', (e) => {
      if (e.target.closest('input, textarea, button, a, dialog') || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === ' ' && !$('#btn-play').disabled) { e.preventDefault(); $('#btn-play').click(); }
    });

    setInterval(() => {
      if (dayNumber() !== today) { location.reload(); return; }
      const c = document.querySelector('.countdown');
      if (c) c.textContent = countdown();
    }, 1000);
  }

  bind();
  renderVolume();
  applyVolumeUi();
  render();
  if (!data.seenHelp) { data.seenHelp = true; save(); $('#dlg-help').showModal(); }

  loadSong().then(render).catch((err) => {
    $('#play-label').replaceChildren(err.message || "Couldn't load today's song.", ' ',
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); location.reload(); } }, 'Try again'));
  });
})();
