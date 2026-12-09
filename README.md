# Misacorp music games

Two static web apps that play 30-second song previews from Deezer. Neither needs a backend, an account or an API key.

| Folder | App | What it's for |
| --- | --- | --- |
| [`quiz/`](quiz/) | **Name That Clip** | A slide deck for hosting a live music quiz in a room. See [quiz/README.md](quiz/README.md). |
| [`daily/`](daily/) | **Earful** | A daily song-guessing game for the web: one song a day, the same for everyone. |
| [`tools/`](tools/) | | Builds Earful's song list. |

Run both apps locally from this folder:

```bash
python3 -m http.server 8765
```

Then open http://localhost:8765/quiz/ or http://localhost:8765/daily/.

Live: Earful is at https://earful.misacorp.dev/ and the quiz deck at https://earful.misacorp.dev/custom-quiz/ (not linked from Earful).

## Earful (daily game)

- Every day at local midnight there's a new song. Puzzle #1 is 8 December 2026 (`LAUNCH` in `daily/game.js`).
- Players hear 1 s, then 3, 7, 15 and 30 s. Each wrong guess or skip unlocks the next clip. They get five tries.
- Guesses are picked from Deezer search results. A guess counts as right if it's the same song by the same artist, in any version (remaster, compilation, and so on). The right artist with the wrong song shows 🟨.
- Progress, streaks and the guess distribution are kept in the player's localStorage.
- **Share result** copies text like this:

  ```
  Earful #12 3/5
  🔊 ⬛🟥🟩⬜⬜
  https://earful.misacorp.dev/
  ```

### The song list

- [`tools/daily-songs.txt`](tools/daily-songs.txt) holds the play order: line 1 is day 1. It has 582 songs, which lasts until July 2028. After that the list starts over from the top.
- **Only ever add songs at the end.** Inserting, removing or reordering lines changes the song for days that have already been played.
- After editing the list, rebuild the encoded file the site ships:

  ```bash
  node tools/build-daily-songs.mjs --check-audio
  ```

  This looks up each new line on Deezer and skips karaoke, tribute and live versions. With `--check-audio` (needs ffmpeg) it also flags songs that start too quietly for a 1-second clip. It reports anything that wasn't found or looks mismatched. Results are cached in `tools/daily-songs.cache.json`, so later runs only look up new lines.
- `daily/songs.js` contains the list base64-encoded and reversed, so a casual look at the page source doesn't show any answers. Anyone determined can decode it, and the comment above it says so.
- The deployed site doesn't include `tools/`, but if the repository is public, `tools/daily-songs.txt` shows the full list in plain text on GitHub. Keep the repository private, or leave that file uncommitted, if that bothers you.

### Hosting on GitHub Pages

1. Push this project to a GitHub repository. Free accounts need the repository to be public for Pages; paid plans can use a private one.
2. In **Settings → Pages**, set **Source** to **GitHub Actions**. The workflow in `.github/workflows/pages.yml` publishes on every push to `main` that changes `daily/` or `quiz/`: Earful at the site root and the quiz at `/custom-quiz/`.
3. In **Settings → Pages → Custom domain**, enter your subdomain (for example `earful.misacorp.dev`) and tick **Enforce HTTPS** once the certificate is ready.
4. At your DNS provider, add a `CNAME` record from that subdomain to `<your-github-username>.github.io`. If DNS is on Cloudflare, set the record to **DNS only** (grey cloud) so GitHub can issue the certificate.

`.dev` domains only work over HTTPS. GitHub Pages provides the certificate, usually within an hour of the DNS record working.

**Cloudflare Pages works just as well:** create a Pages project from the repository, leave the build command empty, set the output directory to `daily`, and add the custom domain in the project settings.
