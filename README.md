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
- Open **Settings → Sources** and add your NAS. Either of these works:
  - a network folder, for example `\\192.168.1.20\Movies` (fastest; the NAS needs no web server), or a folder on the PC, for example `D:\Movies`
  - a web link, for example `http://192.168.1.20/Movies/`

  The PC must be on the same network as the NAS, and Windows must be able to open the folder (try it in File Explorer first).
- OpenFlix then reads every source by itself and fills the **Library** (all videos from all sources, with a picker for one source) and search.
  Adding or removing a source updates the Library. A big library keeps filling in every minute until it's done.
  "Rebuild nightly" here means: rebuild when the app starts, if the index is more than a day old.

## Every family PC, one library

Copy `OpenFlix.exe` to each PC. Then on the first PC open **Settings → Library folder**, type a folder on the NAS that every PC can open
(for example `\\192.168.1.20\Movies\OpenFlix`) and press **Use this folder**. The app copies its library there and restarts.
Do the same on the other PCs with the same folder: they join that library.

Every PC then shares the sources, the Library, posters, the TMDB key and the profiles (each person's Continue Watching and My List).
Downloads and player settings stay on each PC. If the NAS is off when the app starts, it says so and uses that PC's own copy until next time.
**This PC only** goes back to a library kept on the PC.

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
- **Quality**: if a video has a light copy (a smaller copy of the same movie in its folder, for example a 720p MP4 next to a 1080p MKV), Auto plays the copy unless the connection is comfortably fast.
  Choose **Always the light copy** for the smoothest play. You can also tick **Smooth play** in Settings → This device.
- **Light mode for slow PCs** makes 4K and HEVC files easier to decode, with a slightly softer picture.

The top line of the menu shows what's playing, the buffer size and the measured speed.

If Wi-Fi drops mid-movie, the player reconnects by itself. It tries up to 5 times and carries on from the same spot.
A minute before a video ends, it starts loading the next one, so the next episode starts without a wait.

## Titles, copies and profiles

- File names are cleaned up: `www.Site.xyz - Drishyam 2 (2022) Malayalam HDRip.mkv` shows as **Drishyam 2 (2022)**, and `S01E02` episodes are recognised.
- A movie in several copies (1080p MKV, 720p MP4) is one tile. It plays the smallest copy that needs no conversion; the details window lets you pick another.
- Language tags (Tamil, Malayalam, Dual audio...) show in the details window and list view.
- Without a TMDB key, posters and plots come free from Cinemeta (IMDb). **Wrong poster?** in the details window lets you pick the right one.
- **Profile** (top bar) keeps Continue Watching and My List per person. In this app they're kept on this PC; in the Google version they follow you to every device.
- A long **Update index** carries on by itself every minute until it's done. A folder that can't be read keeps its videos in the index.

After updating, run **Settings → Full rescan** once, so the index gets the new details.

## Downloads

Open a movie and press **Download**, or **Download light copy** (the smallest other copy of the same movie, if there is one).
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
- `backend/shim.js` stands in for Google's services. Sheets tabs become JSON files in the library folder (`%AppData%\OpenFlix` unless you chose a shared one),
  web requests and network folders are read from this PC, and the "script lock" is a `lock.txt` file, so two PCs never write the library at the same moment.

So when OpenFlix changes, update both:
1. Copy the new `Code.gs` into `backend`.
2. Run `python3 make-pages.py` and copy `openflix-pages/index.html` into `web`.
3. Upload both to GitHub. It rebuilds the app on its own.

## Needs

Windows 10 or 11 (64-bit). The Microsoft Edge WebView2 Runtime is already on most PCs.
If it's missing, the app offers the download link.
