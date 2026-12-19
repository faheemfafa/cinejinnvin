using LibVLCSharp.Shared;
using LibVLCSharp.WinForms;

namespace OpenFlix;

/// The built-in VLC player: plays every format (MKV, AVI, HEVC, Dolby/DTS sound, http:// links),
/// with audio-language, subtitle and speed menus. Reports the position back so Continue Watching works.
/// Smooth streaming: it times the connection and picks the buffer (and the 720p copy when the connection is too slow),
/// picks up from the same spot when Wi-Fi drops, and starts loading the next video a minute before this one ends.
public class PlayerForm : Form
{
    static LibVLC? vlc;   // one VLC engine for the whole app (slow to start)

    readonly Action<object> send;
    readonly MediaPlayer mp;
    readonly VideoView view;
    readonly Panel bar = new() { Dock = DockStyle.Bottom, Height = 74, BackColor = Color.FromArgb(20, 20, 20) };
    readonly TrackBar seek = new() { Dock = DockStyle.Top, Maximum = 1000, TickStyle = TickStyle.None, Height = 30, TabStop = false };
    readonly Label time = new() { AutoSize = true, ForeColor = Color.Gainsboro, Margin = new Padding(10, 10, 10, 0), Text = "0:00 / 0:00" };
    readonly Button playBtn;
    readonly TrackBar volume = new() { Maximum = 150, Value = 100, Width = 110, TickStyle = TickStyle.None, TabStop = false };
    readonly System.Windows.Forms.Timer tick = new() { Interval = 500 };

    // Streaming choices, remembered in %AppData%\OpenFlix\player.json.
    // Buffer 0 = Auto. Quality: "auto" (light copy on slow connections), "original" or "720p" (always the light copy).
    public record Prefs(int Buffer = 0, bool Light = false, string Quality = "auto");
    static readonly string PrefsFile = Path.Combine(Backend.LocalDir, "player.json");   // per PC
    static Prefs prefs = LoadPrefs();
    volatile float buffering = 100;   // VLC's "filling the buffer" percent

    static readonly HttpClient http = new() { Timeout = TimeSpan.FromSeconds(15) };
    static readonly Dictionary<string, (double Mbps, DateTime At)> speeds = new();   // per server, for 10 minutes

    string playingUrl = "", status = "";
    int playingBuffer, reconnects, steadyTicks;
    long lastTime, knownLength;
    double speedNow;
    bool prefetched;

    PlayRequest? now;
    Media? media;
    VideoCache? cache;      // fast multi-connection streaming for the file that's playing
    MediaInput? input;
    bool dragging, ended;
    int sinceReport;
    Point lastMouse;
    DateTime lastMove = DateTime.Now;

    public PlayerForm(Action<object> send)
    {
        this.send = send;
        vlc ??= NewEngine();
        mp = new MediaPlayer(vlc) { EnableMouseInput = false, EnableKeyInput = false };   // keys and clicks go to this window
        view = new VideoView { Dock = DockStyle.Fill, MediaPlayer = mp, BackColor = Color.Black };

        Text = "OpenFlix";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = Color.Black;
        KeyPreview = true;
        StartPosition = FormStartPosition.CenterScreen;
        Size = new Size(1280, 760);

        var row = new FlowLayoutPanel { Dock = DockStyle.Fill, WrapContents = false, Padding = new Padding(6, 2, 6, 0) };
        playBtn = Btn("Pause", (_, _) => TogglePause());
        row.Controls.Add(playBtn);
        row.Controls.Add(Btn("-10s", (_, _) => Jump(-10)));
        row.Controls.Add(Btn("+10s", (_, _) => Jump(10)));
        row.Controls.Add(time);
        row.Controls.Add(MenuBtn("Audio ▾", AudioMenu));
        row.Controls.Add(MenuBtn("Subtitles ▾", SubtitleMenu));
        row.Controls.Add(MenuBtn("Speed ▾", SpeedMenu));
        row.Controls.Add(MenuBtn("Streaming ▾", StreamingMenu));
        row.Controls.Add(new Label { Text = "Volume", AutoSize = true, ForeColor = Color.Gainsboro, Margin = new Padding(14, 10, 0, 0) });
        row.Controls.Add(volume);
        row.Controls.Add(Btn("Full screen (F)", (_, _) => ToggleFullScreen()));
        bar.Controls.Add(row);
        bar.Controls.Add(seek);
        Controls.Add(view);
        Controls.Add(bar);

        seek.Scroll += (_, _) => dragging = true;
        seek.MouseUp += (_, _) => { if (dragging) mp.Position = seek.Value / 1000f; dragging = false; };
        volume.ValueChanged += (_, _) => mp.Volume = volume.Value;

        // VLC raises these on its own thread: hop to the window's thread, never call VLC back from inside them.
        // Ending more than 30 s early, or an error after it was playing, means the connection dropped: pick up again.
        mp.EndReached += (_, _) => BeginInvoke(() => { if (lastTime > 0 && knownLength > 0 && lastTime < knownLength - 30000) OnDrop(); else OnEnded(); });
        mp.Buffering += (_, e) => buffering = e.Cache;
        mp.EncounteredError += (_, _) => BeginInvoke(() =>
        {
            if (lastTime > 0) { OnDrop(); return; }
            status = "";
            MessageBox.Show(this, "VLC couldn't open this video. The server may be offline or the link may have changed.",
                "OpenFlix", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        });

        tick.Tick += (_, _) => OnTick();
        tick.Start();
    }

    static LibVLC NewEngine()
    {
        Core.Initialize(Program.AppFile("libvlc", "win-x64"));   // the VLC files shipped inside OpenFlix.exe
        // Bigger buffer for the NAS over Wi-Fi; no file name painted over the video.
        return new LibVLC("--network-caching=3000", "--no-video-title-show");
    }

    public async void Open(PlayRequest r)
    {
        Report();   // save where the previous video stopped
        now = r;
        ended = prefetched = false;
        reconnects = 0; lastTime = knownLength = 0;
        Text = $"{r.Title} – OpenFlix";
        status = "Checking the connection...";
        var (url, buffer) = await Decide(r);
        if (!ReferenceEquals(now, r) || IsDisposed) return;   // another video was picked meanwhile
        var vc = url.StartsWith("http", StringComparison.OrdinalIgnoreCase) ? await VideoCache.ForPlaying(url) : null;
        if (!ReferenceEquals(now, r) || IsDisposed) { if (vc != cache) vc?.Dispose(); return; }
        var oldCache = cache;
        cache = vc;
        status = "";
        Start(r, url, buffer, r.Start);
        if (oldCache != null && oldCache != vc) oldCache.Dispose();
    }

    /// Which file (original or 720p copy) and how big a buffer, from the measured connection speed.
    async Task<(string Url, int Buffer)> Decide(PlayRequest r)
    {
        bool lite = !string.IsNullOrEmpty(r.Lite);
        string url = prefs.Quality == "720p" && lite ? r.Lite! : r.Url;
        bool auto = prefs.Buffer == 0 || (prefs.Quality == "auto" && lite);
        speedNow = auto ? await SpeedOf(r.Url, false) : 0;
        double need = url == r.Lite ? 0.5 : Need(r.Res);   // MB/s a typical file of this size needs
        // Auto switches to the light copy unless the connection is comfortably fast (2x what the original needs).
        if (prefs.Quality == "auto" && lite && speedNow < need * 2)   // includes "couldn't measure"
            { url = r.Lite!; need = 0.5; }
        int buffer = prefs.Buffer != 0 ? prefs.Buffer
                   : speedNow <= 0 ? 10000 : speedNow >= need * 2 ? 3000 : speedNow >= need * 1.2 ? 10000 : 30000;
        return (url, buffer);
    }

    static double Need(string? res) => res switch { "4K" => 6, "1080P" => 2.5, "720P" => 1.2, "480P" => 0.6, _ => 2 };

    /// Downloads 4 MB over 4 connections at once (like the cache streams) and times it: MB/s, 0 if it failed.
    static async Task<double> SpeedOf(string url, bool fresh)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u)) return 0;
        if (u.IsFile) return 1000;   // downloaded: on this PC
        lock (speeds)
            if (!fresh && speeds.TryGetValue(u.Authority, out var c) && DateTime.Now - c.At < TimeSpan.FromMinutes(10)) return c.Mbps;
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var got = await Task.WhenAll(Enumerable.Range(0, 4).Select(async k =>
        {
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, u);
                req.Headers.Range = new System.Net.Http.Headers.RangeHeaderValue(k << 20, ((k + 1) << 20) - 1);
                using var res = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
                if (!res.IsSuccessStatusCode) return 0L;
                await using var st = await res.Content.ReadAsStreamAsync();
                var buf = new byte[81920];
                long n = 0;
                int r;
                while (n < 1 << 20 && (r = await st.ReadAsync(buf)) > 0) n += r;   // stops at 1 MB even if Range is ignored
                return n;
            }
            catch (Exception e) when (e is HttpRequestException or TaskCanceledException or IOException) { return 0L; }
        }));
        double mbps = got.Sum() / 1048576.0 / Math.Max(0.05, sw.Elapsed.TotalSeconds);
        lock (speeds) speeds[u.Authority] = (mbps, DateTime.Now);
        return mbps;
    }

    void Start(PlayRequest r, string url, int buffer, double startSec)
    {
        playingUrl = url; playingBuffer = buffer;
        var old = media;
        var oldInput = input;
        // http-reconnect: VLC itself retries a dropped connection first; OnDrop is the backup.
        var opts = new List<string> { $":network-caching={buffer}", $":file-caching={buffer}", ":http-reconnect" };
        if (startSec > 5) opts.Add($":start-time={startSec:0}");
        // Light mode for slow PCs: skip the H.264 smoothing filter and drop late frames instead of stuttering (slightly softer picture).
        if (prefs.Light) opts.AddRange(new[] { ":avcodec-skiploopfilter=4", ":avcodec-hurry-up", ":drop-late-frames" });
        // From the cache when the server allows it (several connections, reads ahead); otherwise straight from the link.
        input = cache != null && cache.Url == url ? new StreamMediaInput(cache.NewReader()) : null;
        media = input != null ? new Media(vlc!, input, opts.ToArray()) : new Media(vlc!, new Uri(url), opts.ToArray());
        foreach (var s in r.Subs ?? Array.Empty<Sub>())
            if (Uri.TryCreate(s.Url, UriKind.Absolute, out var su)) media.AddSlave(MediaSlaveType.Subtitle, 0, su.AbsoluteUri);
        mp.Play(media);
        mp.Volume = volume.Value;
        playBtn.Text = "Pause";
        old?.Dispose();
        oldInput?.Dispose();
    }

    /// The connection dropped: wait a little longer each time, then carry on from where it stopped (up to 5 tries).
    async void OnDrop()
    {
        var r = now;
        if (r is null || ended) return;
        if (reconnects >= 5)
        {
            status = "";
            MessageBox.Show(this, "Lost the connection to the server. Check the Wi-Fi or the NAS, then press Play to try again.",
                "OpenFlix", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            ended = true;   // Play starts it again
            return;
        }
        reconnects++;
        steadyTicks = 0;
        status = $"Connection lost, reconnecting ({reconnects} of 5)...";
        await Task.Delay(3000 * reconnects);
        if (!ReferenceEquals(now, r) || IsDisposed) return;
        Start(r, playingUrl, playingBuffer, Math.Max(0, lastTime / 1000.0 - 3));
    }

    void OnEnded()
    {
        if (now is null) return;
        ended = true;
        var d = mp.Length / 1000.0;
        send(new { type = "progress", key = now.Key, t = d, d });
        send(new { type = "ended", key = now.Key });   // the page answers with the next video, or "close"
    }

    void OnTick()
    {
        long len = mp.Length, t = mp.Time;
        if (len > 0) knownLength = len;
        if (mp.IsPlaying && t > 0)
        {
            lastTime = t;
            if (status.StartsWith("Connection lost")) status = "";
            if (++steadyTicks > 60) reconnects = 0;   // 30 s of good playback: a later drop gets 5 fresh tries
        }
        if (len > 0 && !dragging) seek.Value = Math.Clamp((int)(t * 1000 / len), 0, 1000);
        var problem = cache?.Problem ?? "";
        time.Text = $"{Clock(t)} / {Clock(len)}" + (status != "" ? "   " + status : problem != "" ? "   " + problem
                  : buffering < 100 ? $"   Buffering {buffering:0}%" + (cache != null ? " · " + cache.Status : "") : "");

        // A minute before the end, start loading the next video so it begins without a wait.
        if (!prefetched && now?.Next is { } next && len > 0 && t > 0 && len - t < 60000)
        {
            prefetched = true;
            VideoCache.Prefetch(next.Url);
        }
        if (++sinceReport >= 10) Report();   // every 5 s

        // Full screen: show the controls when the mouse moves, hide them after 3 s.
        if (FormBorderStyle == FormBorderStyle.None)
        {
            if (Cursor.Position != lastMouse) { lastMouse = Cursor.Position; lastMove = DateTime.Now; }
            bar.Visible = (DateTime.Now - lastMove).TotalSeconds < 3 || !mp.IsPlaying;
        }
    }

    void Report()
    {
        sinceReport = 0;
        if (now is null || ended || mp.Length <= 0) return;
        send(new { type = "progress", key = now.Key, t = mp.Time / 1000.0, d = mp.Length / 1000.0 });
    }

    void TogglePause()
    {
        if (ended && now != null)
        {
            bool atEnd = knownLength > 0 && lastTime >= knownLength - 30000;
            ended = false; reconnects = 0;
            Start(now, playingUrl, playingBuffer, atEnd ? 0 : lastTime / 1000.0);
            playBtn.Text = "Pause";
            return;
        }
        mp.Pause();   // toggles
        playBtn.Text = mp.IsPlaying ? "Play" : "Pause";   // IsPlaying still shows the old state here
        Report();
    }

    void Jump(int seconds)
    {
        if (mp.Length <= 0) return;
        mp.Time = Math.Clamp(mp.Time + seconds * 1000L, 0, mp.Length - 1000);
    }

    void ToggleFullScreen()
    {
        bool full = FormBorderStyle != FormBorderStyle.None;
        WindowState = FormWindowState.Normal;
        FormBorderStyle = full ? FormBorderStyle.None : FormBorderStyle.Sizable;
        WindowState = full ? FormWindowState.Maximized : FormWindowState.Normal;
        bar.Visible = true;
        lastMove = DateTime.Now;
    }

    // ----- menus (built when opened, because the tracks are only known once the video has started) -----

    void AudioMenu(ContextMenuStrip m)
    {
        foreach (var t in mp.AudioTrackDescription.Where(t => t.Id >= 0))
            Item(m, t.Name, t.Id == mp.AudioTrack, () => mp.SetAudioTrack(t.Id));
        if (m.Items.Count == 0) m.Items.Add(new ToolStripMenuItem("No audio tracks yet") { Enabled = false });
    }

    void SubtitleMenu(ContextMenuStrip m)
    {
        Item(m, "Off", mp.Spu < 0, () => mp.SetSpu(-1));
        foreach (var t in mp.SpuDescription.Where(t => t.Id >= 0))
            Item(m, t.Name, t.Id == mp.Spu, () => mp.SetSpu(t.Id));
        m.Items.Add(new ToolStripSeparator());
        m.Items.Add("Load subtitle file…", null, (_, _) =>
        {
            using var f = new OpenFileDialog { Filter = "Subtitles|*.srt;*.vtt;*.ass;*.ssa;*.sub|All files|*.*" };
            if (f.ShowDialog(this) == DialogResult.OK) mp.AddSlave(MediaSlaveType.Subtitle, new Uri(f.FileName).AbsoluteUri, true);
        });
    }

    void StreamingMenu(ContextMenuStrip m)
    {
        var info = (playingUrl != "" && playingUrl == now?.Lite ? "Playing the light copy" : "Playing the original") +
                   $" · {playingBuffer / 1000} s buffer" + (speedNow > 0 ? $" · connection about {speedNow:0.0} MB/s" : "");
        m.Items.Add(new ToolStripMenuItem(info) { Enabled = false });
        m.Items.Add(new ToolStripMenuItem(cache != null && cache.Url == playingUrl ? "Fast streaming: " + cache.Status
                                          : "Fast streaming: off (this server can't send parts of a file)") { Enabled = false });
        m.Items.Add(new ToolStripSeparator());
        // The NAS sends the file as it is, so "quality" here is how much VLC reads ahead and how hard the PC works.
        Item(m, "Auto buffer (picks it from the connection speed)", prefs.Buffer == 0, () => Apply(prefs with { Buffer = 0 }));
        foreach (var (ms, name) in new[] { (1000, "Quick start (1 s buffer)"), (3000, "Normal (3 s buffer)"),
                                            (10000, "Smooth: slow Wi-Fi (10 s buffer)"), (30000, "Very smooth: weak Wi-Fi (30 s buffer)") })
            Item(m, name, prefs.Buffer == ms, () => Apply(prefs with { Buffer = ms }));
        m.Items.Add(new ToolStripSeparator());
        m.Items.Add(new ToolStripSeparator());
        if (string.IsNullOrEmpty(now?.Lite))
            m.Items.Add(new ToolStripMenuItem("Quality: this video has no light copy (faststart.sh --light makes one)") { Enabled = false });
        else
            foreach (var (q, name) in new[] { ("auto", "Quality: Auto (light copy unless the connection is fast)"), ("original", "Quality: Original"),
                                              ("720p", "Quality: Always the light copy (smoothest)") })
                Item(m, name, prefs.Quality == q, () => Apply(prefs with { Quality = q }));
        m.Items.Add(new ToolStripSeparator());
        Item(m, "Light mode for slow PCs (4K / HEVC stutters)", prefs.Light, () => Apply(prefs with { Light = !prefs.Light }));
    }

    /// Saves the choice and restarts the current video from the same spot with it.
    void Apply(Prefs p)
    {
        prefs = p;
        try { File.WriteAllText(PrefsFile, System.Text.Json.JsonSerializer.Serialize(p)); } catch (IOException) { }
        if (now != null && lastTime > 0) Open(now with { Start = lastTime / 1000.0 });
    }

    static Prefs LoadPrefs()
    {
        try { return System.Text.Json.JsonSerializer.Deserialize<Prefs>(File.ReadAllText(PrefsFile)) ?? new Prefs(); }
        catch (Exception) { return new Prefs(); }
    }

    void SpeedMenu(ContextMenuStrip m)
    {
        foreach (var r in new[] { 0.5f, 0.75f, 1f, 1.25f, 1.5f, 2f })
            Item(m, r == 1f ? "Normal" : $"{r}×", Math.Abs(mp.Rate - r) < 0.01, () => mp.SetRate(r));
    }

    static void Item(ContextMenuStrip m, string text, bool on, Action pick) =>
        m.Items.Add(new ToolStripMenuItem(text, null, (_, _) => pick()) { Checked = on });

    Button MenuBtn(string text, Action<ContextMenuStrip> fill)
    {
        var b = Btn(text, null);
        b.Click += (_, _) =>
        {
            var m = new ContextMenuStrip();
            fill(m);
            m.Closed += (_, _) => BeginInvoke(m.Dispose);
            m.Show(b, new Point(0, -m.PreferredSize.Height));
        };
        return b;
    }

    static Button Btn(string text, EventHandler? click)
    {
        var b = new Button
        {
            Text = text, AutoSize = true, TabStop = false, FlatStyle = FlatStyle.Flat,
            ForeColor = Color.White, BackColor = Color.FromArgb(45, 45, 45), Margin = new Padding(3, 4, 3, 0),
        };
        b.FlatAppearance.BorderColor = Color.FromArgb(70, 70, 70);
        if (click != null) b.Click += click;
        return b;
    }

    static string Clock(long ms)
    {
        var t = TimeSpan.FromMilliseconds(Math.Max(ms, 0));
        return t.TotalHours >= 1 ? t.ToString(@"h\:mm\:ss") : t.ToString(@"m\:ss");
    }

    // Space pause · ←/→ 10 s · ↑/↓ volume · F / F11 / Enter full screen · M mute · A / S next audio / subtitle · Esc leave full screen or close
    protected override bool ProcessCmdKey(ref Message msg, Keys keys)
    {
        switch (keys)
        {
            case Keys.Space: TogglePause(); return true;
            case Keys.Left: Jump(-10); return true;
            case Keys.Right: Jump(10); return true;
            case Keys.Up: volume.Value = Math.Min(volume.Maximum, volume.Value + 5); return true;
            case Keys.Down: volume.Value = Math.Max(0, volume.Value - 5); return true;
            case Keys.F: case Keys.F11: case Keys.Enter: ToggleFullScreen(); return true;
            case Keys.M: mp.Mute = !mp.Mute; return true;
            case Keys.A: Cycle(mp.AudioTrackDescription.Select(t => t.Id).Where(i => i >= 0).ToArray(), mp.AudioTrack, i => mp.SetAudioTrack(i)); return true;
            case Keys.S: Cycle(mp.SpuDescription.Select(t => t.Id).ToArray(), mp.Spu, i => mp.SetSpu(i)); return true;
            case Keys.Escape:
                if (FormBorderStyle == FormBorderStyle.None) ToggleFullScreen(); else Close();
                return true;
        }
        return base.ProcessCmdKey(ref msg, keys);
    }

    static void Cycle(int[] ids, int current, Action<int> set)
    {
        if (ids.Length == 0) return;
        set(ids[(Array.IndexOf(ids, current) + 1) % ids.Length]);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        tick.Stop();
        Report();
        if (now != null) send(new { type = "closed", key = now.Key });
        mp.Stop();
        base.OnFormClosing(e);
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        view.MediaPlayer = null;
        mp.Dispose();
        media?.Dispose();
        input?.Dispose();
        cache?.Dispose();
        tick.Dispose();
        base.OnFormClosed(e);
    }
}
