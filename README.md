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

In the main window, F5 reloads and F11 goes full screen.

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
