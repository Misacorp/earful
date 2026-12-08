# Name That Clip

A music quiz deck for presenting on a big screen. Each slide holds a few songs, and each song has clips of growing length. A clip is worth fewer points the longer it is. The last slide shows all the answers, with a play button for each song.

The app only sets up and presents the songs. Teams, team names and scoring happen in the room, on paper.

## What it needs

- **A modern browser** (Chrome, Edge, Firefox or Safari) on the laptop connected to the projector and speakers.
- **Internet access to Deezer**: `api.deezer.com` and `*.dzcdn.net`. You don't need a Deezer account or an API key. Test the office network beforehand, because some corporate firewalls block streaming CDNs.
- **Optional: Node 18 or newer**, only if you want the command-line generator (`generate.mjs`).

Nothing to install or build. It's plain HTML, CSS and JS.

## Running it

```bash
python3 -m http.server 8765   # run inside the quiz/ folder
```

Then open http://localhost:8765. Double-clicking `index.html` usually works too, but a local server is more reliable.

The quiz and your place in the deck are saved in the browser's localStorage, so reloading the page mid-quiz loses nothing. Use **Export quiz** to keep a copy, or to move the quiz to another computer.

## Making a quiz

**In the app (Setup tab):** paste songs one per line (`Artist - Title` or a Deezer track link) and click **Find songs** (or press ⌘/Ctrl+Enter). Check each match with ▶. If Deezer picked a cover, live or compilation version, choose another from the dropdown.

**From a file:**

```bash
node generate.mjs songs.example.txt -o quizzes/friday.json --title "Friday Quiz" --clips 3,7,15,25 --per-slide 5
```

Then load the file with **Import quiz…**. You can also ask Claude to produce one from a list of songs.

Quiz file format:

```json
{
  "title": "Friday Quiz",
  "clips": [3, 7, 15, 25],
  "songsPerSlide": 5,
  "songs": [{ "id": 4091937401, "title": "Bohemian Rhapsody", "artist": "Queen", "album": "A Night At The Opera", "cover": "https://…" }]
}
```

Only `id` matters for playback. The other song fields are what the answers slide shows.

## Hosting the quiz

- **Start quiz** begins at slide 1 with no clips marked as played. The **Quiz** tab resumes where you left off.
- Each clip button shows its points (for example **4 pts · 3 s**). Click it to play that many seconds from the start of the clip, and click it again to stop early. Playback is scheduled with the Web Audio API and stops exactly at the mark.
- Clips you've already played turn dashed, and the progress bar has a tick at each clip length.
- After the last song slide comes **Answers**: every song's cover, title and artist, with ▶ to play its full 30-second preview.
- Keys: **← →** change slide, **Esc** stops audio.

## Things to know

- **Previews are 30 seconds long**, so no clip can be longer than 30 s.
- **Deezer chooses where each preview starts.** In my checks the previews started at the beginning of the track, but Deezer doesn't promise that for every song. Listen to each one in Setup.
- **Preview links expire after about 15 minutes.** The app stores only track IDs. It fetches fresh links when you open the Quiz tab, then keeps the audio in memory, so expiring links don't matter during the quiz. After a page reload, wait for "Audio ready".
- Some tracks have no preview in some countries. Those songs show as failed in the quiz. Swap them in Setup.
- Use is subject to [Deezer's API terms](https://developers.deezer.com/termsofuse). This app streams previews and never stores audio files.
