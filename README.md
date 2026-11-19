# OpenFlix for Windows (standalone)

One file, `OpenFlix.exe`. It needs no Google, no Apps Script link and no family code.
- It reads your NAS folders directly from the PC.
- Videos play in a built-in **VLC player**. That covers every format: MKV, AVI, HEVC, Dolby / DTS sound and `http://` links.
- The player has **Audio** (language), **Subtitles** and **Speed** menus, and full screen.
- **Continue Watching**, **My List**, the **index** (All Videos and search) and **covers** all work. They're kept on this PC.

## Build it on GitHub (free, about 5 minutes)

1. On github.com, click **+ → New repository**, name it `OpenFlix-Windows`, and click **Create repository**.
2. Click **uploading an existing file** and drag in everything in this folder **except** the `.github` folder:
   - `OpenFlix.csproj`, `Program.cs`, `MainForm.cs`, `PlayerForm.cs`, `Backend.cs`
   - `app.ico`, `README.md`
   - the `web` and `backend` folders

   Then click **Commit changes**.
3. Click **Add file → Create new file** and name it `.github/workflows/build-windows.yml`.
   Paste in everything from `build-windows-workflow.yml` and click **Commit changes**.
4. Open the **Actions** tab and wait for the green tick.
5. Open the run, download **OpenFlix** under **Artifacts**, and unzip it. That gives you `OpenFlix.exe`.
   Put it anywhere (Desktop, a USB stick) and double-click it.

## First start

- Windows says "Windows protected your PC" because the app isn't signed by a company. Click **More info → Run anyway**.
- The first start takes a few seconds longer while it unpacks itself.
- Open **Settings → Sources** and add your NAS link, for example `http://192.168.1.20/Movies/`.
  The PC must be on the same network as the NAS.
- Then **Settings → Update index** fills **All Videos** and search.
  "Rebuild nightly" here means: rebuild when the app starts, if the index is more than a day old.

## Another family PC

Copy `OpenFlix.exe` to it. Either add the NAS link there too, or copy this folder from the first PC:
`%AppData%\OpenFlix`. It holds the sources, index, covers and TMDB key.

## Keys in the player

| Key | Action |
|-----|--------|
| Space | Pause or play |
| ← / → | Back or forward 10 seconds |
| ↑ / ↓ | Volume |
| F, F11 or Enter | Full screen |
| A / S | Next audio language / next subtitle |
| M | Mute |
| Esc | Leave full screen, or close the player |

**Fast streaming** is always on.
- The player downloads the video over 6 connections at once, in 4 MB pieces, and stays up to 1 GB ahead of what's playing.
- Many servers limit the speed of each connection, so this is often several times faster.
- The pieces are kept in a cache on the PC, up to 20 GB, and the oldest are removed first. Going back, or watching again, is instant.
- If the server answers 429 ("too many requests"), the player uses fewer connections.
- When you open a movie's details, the app already loads its first 64 MB, so Play starts at once.
- A server that can't send parts of a file falls back to normal streaming. **Streaming ▾** shows which one is in use and the live speed.

**Streaming ▾** in the player:
- **Auto buffer** (the default) times your connection to the server and picks the buffer: 3, 10 or 30 seconds.
- **Quality**: if a video has a light copy (made with `faststart.sh --light`, or `--720p`), Auto plays the copy unless the connection is comfortably fast.
  Choose **Always the light copy** for the smoothest play. You can also tick **Smooth play** in Settings → This device.
- **Light mode for slow PCs** makes 4K and HEVC files easier to decode, with a slightly softer picture.

The top line of the menu shows what's playing, the buffer size and the measured speed.

If Wi-Fi drops mid-movie, the player reconnects by itself. It tries up to 5 times and carries on from the same spot.
A minute before a video ends, it starts loading the next one, so the next episode starts without a wait.

## Downloads

Open a movie and press **Download**, or **Download light copy** for a much smaller file.
- Files go to `Downloads\OpenFlix` on the PC, one at a time.
- If Wi-Fi drops, the download resumes from where it stopped, even after you close and reopen the app.
- Downloaded movies show **Downloaded** on their tile. They play from the PC, so they never buffer and work without the NAS, for example on a trip.
- **Settings → Downloads** shows progress, and has Play, Cancel, Delete and Open folder.

## Checking links

**Settings → Link check → Check all links** tests every source and every video in the index.
- It works slowly on purpose, so servers don't answer 429.
- Each link is reported as working, dead, moved, needs a login, server busy or slow, with its speed.
- Dead videos are greyed out. **Remove dead from index** takes them out.
- A source that failed shows a red dot in Settings, and an ✕ in the source menu.

**Paste many links** checks a whole list of folder links at once. Then you tick the good ones to add as sources.

## How it works

- `web/index.html` is the same OpenFlix page as the GitHub Pages version.
- `backend/Code.gs` is the same Code.gs as the Google version.
- `backend/shim.js` stands in for Google's services. Sheets tabs become JSON files in `%AppData%\OpenFlix`, and web requests go out from this PC.

So when OpenFlix changes, update both:
1. Copy the new `Code.gs` into `backend`.
2. Run `python3 make-pages.py` and copy `openflix-pages/index.html` into `web`.
3. Upload both to GitHub. It rebuilds the app on its own.

## Needs

Windows 10 or 11 (64-bit). The Microsoft Edge WebView2 Runtime is already on most PCs.
If it's missing, the app offers the download link.
