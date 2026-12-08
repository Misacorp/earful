#!/usr/bin/env node
// Build a quiz file from a list of songs, then load it with "Import quiz…" in the app.
//
//   node generate.mjs songs.txt -o quizzes/friday.json --title "Friday Quiz" \
//     --clips 3,7,15,25 --per-slide 5
//
// songs.txt: one song per line, "Artist - Title" or a Deezer track link. Lines starting with # are ignored.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const out = opt('-o', opt('--out', null));
const title = opt('--title', 'Music Quiz');
const clips = opt('--clips', '3,7,15,25').split(',').map(Number);
const perSlide = Number(opt('--per-slide', 5));
const input = args[0];

if (!input) {
  console.error('Usage: node generate.mjs songs.txt [-o quiz.json] [--title ..] [--clips 3,7,15,25] [--per-slide 5]');
  process.exit(1);
}
if (!clips.every((n, i) => n > 0 && n <= 30 && (i === 0 || n > clips[i - 1]))) {
  console.error('--clips must be increasing numbers between 0 and 30');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, params = {}) {
  const url = `https://api.deezer.com${path}?${new URLSearchParams(params)}`;
  for (let i = 0; ; i++) {
    const data = await (await fetch(url)).json();
    if (!data.error) return data;
    if (data.error.code !== 4 || i > 3) throw new Error(data.error.message || 'Deezer error');
    await sleep(1200 * (i + 1));
  }
}
const playable = (t) => t && t.id && t.readable !== false && t.preview;

async function search(line) {
  const id = line.match(/deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?track\/(\d+)/i) || line.match(/^(\d{4,})$/);
  if (id) {
    const t = await api(`/track/${id[1]}`);
    return playable(t) ? t : null;
  }
  const parts = line.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) {
    const [artist, ...rest] = parts;
    const r = (await api('/search', { q: `artist:"${artist}" track:"${rest.join(' - ')}"`, limit: 10 })).data || [];
    const hit = r.find(playable);
    if (hit) return hit;
  }
  const r = (await api('/search', { q: line.replace(/\s+[-–—]\s+/g, ' '), limit: 10 })).data || [];
  return r.find(playable) || null;
}

const lines = (await readFile(input, 'utf8')).split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
const songs = [];
const missing = [];
for (const line of lines) {
  const t = await search(line).catch((e) => { console.error(`  ! ${line}: ${e.message}`); return null; });
  if (!t) { missing.push(line); console.log(`✗ ${line}  →  no match`); continue; }
  if (songs.some((s) => s.id === t.id)) { console.log(`= ${line}  →  duplicate, skipped`); continue; }
  songs.push({ id: t.id, title: t.title, artist: t.artist.name, album: t.album?.title || '', cover: t.album?.cover_medium || '' });
  console.log(`✓ ${line}  →  ${t.artist.name} — ${t.title} (${t.album?.title || '?'})`);
}

const quiz = { version: 1, title, clips, songsPerSlide: perSlide, songs };
const json = JSON.stringify(quiz, null, 2);
if (out) {
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, json);
  console.log(`\n${songs.length} songs written to ${out}${missing.length ? `, ${missing.length} not found` : ''}.`);
} else {
  console.log(json);
}
