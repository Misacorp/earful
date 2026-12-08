#!/usr/bin/env node
// Builds daily/songs.js (the encoded song list for Earful) from tools/daily-songs.txt.
//
//   node tools/build-daily-songs.mjs --shuffle   # once: daily-songs.src.txt -> daily-songs.txt (play order)
//   node tools/build-daily-songs.mjs             # resolve every line on Deezer and write daily/songs.js
//   node tools/build-daily-songs.mjs --check-audio   # also flag quiet intros (needs ffmpeg)
//
// Line N of daily-songs.txt is the song for day N. Only ever APPEND new songs at the end,
// or past and current days will change for players.
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, 'daily-songs.src.txt');
const LIST = join(here, 'daily-songs.txt');
const CACHE = join(here, 'daily-songs.cache.json');
const OUT = join(here, '..', 'daily', 'songs.js');
const args = new Set(process.argv.slice(2));

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/&/g, ' and ').replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();
const normTitle = (s) => norm(String(s || '').replace(/\((?:feat|ft|with)[^)]*\)|\[[^\]]*\]/gi, '')
  .replace(/\s+-\s+.*(remaster|version|mix|edit|mono|stereo).*$/i, '')
  .replace(/\((?:[^)]*remaster[^)]*|[^)]*version[^)]*|[^)]*mono[^)]*|[^)]*stereo[^)]*)\)/gi, ''));

/* ---------- shuffle (one-off) ---------- */
function rng(seed) {
  return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
async function shuffle() {
  if (existsSync(LIST) && !args.has('--force')) {
    console.error(`${LIST} already exists. Reshuffling would change every day's song. Use --force if the game hasn't launched.`);
    process.exit(1);
  }
  let group = '';
  const items = [];
  for (const raw of (await readFile(SRC, 'utf8')).split('\n')) {
    const line = raw.trim();
    if (line.startsWith('# 1') || line.startsWith('# 2')) group = line;
    if (!line || line.startsWith('#')) continue;
    items.push({ line, group });
  }
  const r = rng(20261208);
  for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
  // avoid the same decade two days running
  for (let i = 1; i < items.length; i++) {
    if (items[i].group !== items[i - 1].group) continue;
    const k = items.findIndex((it, j) => j > i && it.group !== items[i - 1].group && (!items[i + 1] || it.group !== items[i + 1].group));
    if (k > 0) [items[i], items[k]] = [items[k], items[i]];
  }
  await writeFile(LIST, `# Play order: line 1 = day 1. Only append at the end.\n${items.map((i) => i.line).join('\n')}\n`);
  console.log(`Wrote ${items.length} songs to ${LIST}`);
}

/* ---------- Deezer ---------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, params = {}) {
  const url = `https://api.deezer.com${path}?${new URLSearchParams(params)}`;
  for (let i = 0; ; i++) {
    const data = await (await fetch(url)).json();
    if (!data.error) return data;
    if (data.error.code !== 4 || i > 5) throw new Error(data.error.message || 'Deezer error');
    await sleep(1500 * (i + 1));
  }
}
const TITLE_BAD = /karaoke|tribute|instrumental|acoustic|remix|sped up|slowed|live (at|from|in)|\(live|- live|demo\b|cover\b/i;
const ALBUM_BAD = /karaoke|tribute|made famous|in the style of|lullab|8-bit|piano|workout|cover|sing-?along|live (at|from|in)|\(live|\blive\)|kidz|party hits|fitness/i;

async function resolve(line) {
  const [artist, ...rest] = line.split(' - ');
  const title = rest.join(' - ');
  const wantA = norm(artist);
  const wantT = normTitle(title);
  const ok = (t) => {
    if (!t.readable || !t.preview) return false;
    const a = norm(t.artist.name);
    if (!(a === wantA || a.startsWith(`${wantA} `) || wantA.startsWith(`${a} `))) return false;
    if (TITLE_BAD.test(t.title) && !TITLE_BAD.test(title)) return false;
    if (ALBUM_BAD.test(t.album?.title || '')) return false;
    const got = normTitle(t.title);
    return got === wantT || got.startsWith(wantT) || wantT.startsWith(got);
  };
  const pick = (list) => list.filter(ok).sort((x, y) => (normTitle(y.title) === wantT) - (normTitle(x.title) === wantT) || y.rank - x.rank)[0];
  let hit = pick((await api('/search', { q: `artist:"${artist}" track:"${title}"`, limit: 40 })).data || []);
  if (!hit) hit = pick((await api('/search', { q: `${artist} ${title}`, limit: 40 })).data || []);
  return hit ? { id: hit.id, artist, title, dzArtist: hit.artist.name, dzTitle: hit.title, album: hit.album?.title } : null;
}

/* ---------- quiet intro check ---------- */
function meanVolume(buf, seconds) {
  return new Promise((res) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-t', String(seconds), '-i', 'pipe:0', '-af', 'volumedetect', '-f', 'null', '-']);
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', () => { const m = err.match(/mean_volume: (-?[\d.]+) dB/); res(m ? Number(m[1]) : null); });
    p.stdin.on('error', () => {});
    p.stdin.end(buf);
  });
}
async function audioCheck(entry) {
  const r = await fetch(entry.preview, { headers: { Range: 'bytes=0-90000' } });
  const buf = Buffer.from(await r.arrayBuffer());
  return { first1s: await meanVolume(buf, 1), first3s: await meanVolume(buf, 3) };
}

/* ---------- main ---------- */
async function build() {
  const cache = existsSync(CACHE) ? JSON.parse(await readFile(CACHE, 'utf8')) : {};
  const lines = (await readFile(LIST, 'utf8')).split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
  const out = [];
  const missing = [];
  const quiet = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let e = cache[line];
    if (!e || args.has('--refresh')) {
      e = await resolve(line).catch((err) => { console.error(`  ! ${line}: ${err.message}`); return null; });
      if (e) cache[line] = e;
      await sleep(120);
    }
    if (!e) { missing.push(line); out.push(null); continue; }
    if (args.has('--check-audio') && !e.vol) {
      try {
        const fresh = await api(`/track/${e.id}`);
        e.vol = await audioCheck({ preview: fresh.preview });
      } catch (err) { console.error(`  ! audio ${line}: ${err.message}`); }
    }
    if (e.vol && (e.vol.first1s == null || e.vol.first1s < -38 || e.vol.first3s < -32)) quiet.push(`${line}  (1 s: ${e.vol.first1s} dB, 3 s: ${e.vol.first3s} dB)`);
    out.push([e.id, e.artist, e.title]);
    process.stdout.write(`\r${i + 1}/${lines.length}`);
  }
  await writeFile(CACHE, JSON.stringify(cache, null, 1));
  console.log('');
  if (missing.length) {
    // Skipping a line would move every later song to a different day, so refuse to write.
    console.error(`Not found on Deezer (${missing.length}). Fix or remove these lines (only if the game hasn't reached them yet), then run again:\n  ${missing.join('\n  ')}`);
    process.exit(1);
  }

  const payload = Buffer.from(JSON.stringify(out), 'utf8').toString('base64').split('').reverse().join('');
  await writeFile(OUT, `/*
 * naughty naughty 👀
 *
 * Yes, every future song is in here. No, it isn't encrypted, just turned around a bit.
 * You could decode it and know tomorrow's answer. You could also read the last page of a mystery novel first.
 */
window.EARFUL_SONGS = '${payload}';
`);
  console.log(`Wrote ${out.length} songs to ${OUT}`);
  if (quiet.length) console.log(`\nQuiet intros (${quiet.length}):\n  ${quiet.join('\n  ')}`);
  const mismatched = lines.map((l) => cache[l]).filter((e) => e && normTitle(e.dzTitle) !== normTitle(e.title));
  if (mismatched.length) console.log(`\nCheck these matches (${mismatched.length}):\n  ${mismatched.map((e) => `${e.artist} - ${e.title}  ->  ${e.dzArtist} - ${e.dzTitle} [${e.album}]`).join('\n  ')}`);
}

if (args.has('--shuffle')) await shuffle(); else await build();
