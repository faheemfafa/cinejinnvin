using LibVLCSharp.Shared;
using LibVLCSharp.WinForms;

namespace OpenFlix;

/// The built-in VLC player: plays every format (MKV, AVI, HEVC, Dolby/DTS sound, http:// links),
/// with audio-language, subtitle and speed menus. Reports the position back so Continue Watching works.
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

    PlayRequest? now;
    Media? media;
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
        mp.EndReached += (_, _) => BeginInvoke(OnEnded);
        mp.EncounteredError += (_, _) => BeginInvoke(() =>
            MessageBox.Show(this, "VLC couldn't open this video. The server may be offline or the link may have changed.",
                "OpenFlix", MessageBoxButtons.OK, MessageBoxIcon.Warning));

        tick.Tick += (_, _) => OnTick();
        tick.Start();
    }

    static LibVLC NewEngine()
    {
        Core.Initialize(Program.AppFile("libvlc", "win-x64"));   // the VLC files shipped inside OpenFlix.exe
        // Bigger buffer for the NAS over Wi-Fi; no file name painted over the video.
        return new LibVLC("--network-caching=3000", "--no-video-title-show");
    }

    public void Open(PlayRequest r)
    {
        Report();   // save where the previous video stopped
        now = r;
        ended = false;
        Text = $"{r.Title} – OpenFlix";
        var old = media;
        media = r.Start > 5
            ? new Media(vlc!, new Uri(r.Url), $":start-time={r.Start:0}")
            : new Media(vlc!, new Uri(r.Url));
        foreach (var s in r.Subs ?? Array.Empty<Sub>())
            if (Uri.TryCreate(s.Url, UriKind.Absolute, out var su)) media.AddSlave(MediaSlaveType.Subtitle, 0, su.AbsoluteUri);
        mp.Play(media);
        mp.Volume = volume.Value;
        playBtn.Text = "Pause";
        old?.Dispose();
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
        if (len > 0 && !dragging) seek.Value = Math.Clamp((int)(t * 1000 / len), 0, 1000);
        time.Text = $"{Clock(t)} / {Clock(len)}";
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
        if (ended && media != null) { ended = false; mp.Stop(); mp.Play(media); playBtn.Text = "Pause"; return; }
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
        tick.Dispose();
        base.OnFormClosed(e);
    }
}
