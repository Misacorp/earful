'use strict';
/*
 * Minimal Deezer client for the browser.
 * api.deezer.com sends no CORS headers, so we use its JSONP mode (output=jsonp).
 * Preview MP3s on dzcdn.net do allow CORS, so they can be fetched normally.
 */
window.Deezer = (() => {
  const API = 'https://api.deezer.com';
  let seq = 0;

  function jsonp(path, params = {}) {
    return new Promise((resolve, reject) => {
      const cb = `__dz_${Date.now().toString(36)}_${seq++}`;
      const qs = new URLSearchParams({ ...params, output: 'jsonp', callback: cb });
      const script = document.createElement('script');
      const timer = setTimeout(() => finish(new Error('Deezer did not respond in time')), 12000);

      function finish(err, data) {
        clearTimeout(timer);
        window[cb] = () => {}; // a late response must not throw
        setTimeout(() => { delete window[cb]; }, 30000);
        script.remove();
        if (err) reject(err); else resolve(data);
      }

      window[cb] = (data) => {
        if (data && data.error) {
          const e = new Error(data.error.message || 'Deezer error');
          e.code = data.error.code;
          finish(e);
        } else {
          finish(null, data);
        }
      };
      script.onerror = () => finish(new Error('Could not reach Deezer (network or firewall?)'));
      script.src = `${API}${path}?${qs}`;
      document.head.appendChild(script);
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Deezer allows ~50 requests / 5 s. Code 4 = quota exceeded: back off and retry.
  async function call(path, params, tries = 4) {
    for (let i = 0; ; i++) {
      try {
        return await jsonp(path, params);
      } catch (err) {
        if (i >= tries - 1 || (err.code !== 4 && err.code !== 700)) throw err;
        await sleep(1200 * (i + 1));
      }
    }
  }

  const playable = (t) => t && t.id && t.readable !== false && t.preview;

  function toSong(t) {
    return {
      id: t.id,
      title: t.title,
      artist: t.artist ? t.artist.name : '',
      album: t.album ? t.album.title : '',
      cover: t.album ? (t.album.cover_medium || t.album.cover || '') : '',
    };
  }

  function track(id) {
    return call(`/track/${encodeURIComponent(id)}`);
  }

  /** Accepts "Artist - Title", free text, a Deezer track URL, or a bare track id. */
  async function search(line) {
    line = line.trim();
    const idMatch = line.match(/deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?track\/(\d+)/i) || line.match(/^(\d{4,})$/);
    if (idMatch) {
      const t = await track(idMatch[1]);
      return playable(t) ? [t] : [];
    }
    let results = [];
    const parts = line.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) {
      const [artist, ...rest] = parts;
      const q = `artist:"${artist}" track:"${rest.join(' - ')}"`;
      results = ((await call('/search', { q, limit: 15 })).data || []).filter(playable);
    }
    if (!results.length) {
      const q = line.replace(/\s+[-–—]\s+/g, ' ');
      results = ((await call('/search', { q, limit: 15 })).data || []).filter(playable);
    }
    return results.slice(0, 8);
  }

  return { search, track, toSong };
})();
