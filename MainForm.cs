using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace OpenFlix;

/// The OpenFlix page (bundled in the "web" folder) in a WebView2 window. The page talks to this window:
///   {type:'api', id, fn, args}  -> runs in Backend (the same Code.gs as the Google version), reply {type:'api', id, ok, result}
///   {type:'play', url, ...}     -> the video opens in the VLC player window (from the PC if it was downloaded)
///   {type:'download' | 'downloads' | 'dl-cancel' | 'dl-delete' | 'dl-folder', ...} -> Downloads, which answers {type:'downloads', items}
///   {type:'library-folder-get'} / {type:'library-folder', path} -> where the library is kept; a new folder restarts the app
public class MainForm : Form
{
    const string VirtualHost = "openflix.example";   // made-up address the bundled page is served from (keeps its sign-in and history)
    readonly WebView2 web = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.Black };
    readonly Backend backend = new();   // reads the NAS, keeps sources / index / covers on this PC
    readonly Downloads downloads;
    PlayerForm? player;

    public MainForm()
    {
        downloads = new Downloads(Send);
        Text = "OpenFlix";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = Color.Black;
        StartPosition = FormStartPosition.CenterScreen;
        Size = new Size(1280, 800);
        WindowState = FormWindowState.Maximized;
        Controls.Add(web);
        Load += async (_, _) => await StartAsync();
    }

    async Task StartAsync()
    {
        try
        {
            // Keep WebView2's data in AppData: the install folder isn't writable.
            var data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OpenFlix", "WebView2");
            var env = await CoreWebView2Environment.CreateAsync(null, data);
            await web.EnsureCoreWebView2Async(env);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            if (MessageBox.Show(this, "OpenFlix needs the Microsoft Edge WebView2 Runtime, which is missing on this PC.\n\nOpen the download page now?",
                    "OpenFlix", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) == DialogResult.Yes)
                OpenOutside("https://go.microsoft.com/fwlink/p/?LinkId=2124703");
            Close();
            return;
        }

        var core = web.CoreWebView2;
        core.SetVirtualHostNameToFolderMapping(VirtualHost, Program.AppFile("web"), CoreWebView2HostResourceAccessKind.Allow);
        core.Settings.IsStatusBarEnabled = false;
        core.WebMessageReceived += OnPageMessage;
        // "Open in New Tab", "Open sheet" and other new windows go to the normal browser.
        core.NewWindowRequested += (_, e) => { e.Handled = true; OpenOutside(e.Uri); };
        core.DocumentTitleChanged += (_, _) => Text = string.IsNullOrWhiteSpace(core.DocumentTitle) ? "OpenFlix" : core.DocumentTitle;
        core.Navigate($"https://{VirtualHost}/index.html");

        if (Backend.SharedMissing)
            MessageBox.Show(this, $"Can't reach the shared library folder:\n{Backend.SharedPath}\n\nIs the NAS on? OpenFlix uses this PC's own library until it's back " +
                "(restart OpenFlix then). Changes made meanwhile stay on this PC.", "OpenFlix", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    async void OnPageMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (TryApi(e.WebMessageAsJson, out var id, out var fn, out var args))
        {
            var reply = await backend.Call(id, fn, args);
            if (!IsDisposed) web.CoreWebView2?.PostWebMessageAsJson(reply);
            return;
        }

        if (TryDownload(e.WebMessageAsJson)) return;

        PlayRequest? m;
        try { m = JsonSerializer.Deserialize<PlayRequest>(e.WebMessageAsJson, PlayRequest.Json); }
        catch (JsonException) { return; }
        if (m is null) return;

        if (m.Type == "play" && Uri.TryCreate(m.Url, UriKind.Absolute, out _))
        {
            // Downloaded: play the file on this PC (offline, no buffering).
            if (downloads.LocalFile(m.Key) is { } local) m = m with { Url = new Uri(local).AbsoluteUri, Lite = null };
            if (player is null || player.IsDisposed)
            {
                player = new PlayerForm(Send);
                player.FormClosed += (_, _) => { player = null; Activate(); };
                player.Show(this);
            }
            player.Open(m);
            player.Activate();
        }
        else if (m.Type == "close") player?.Close();
    }

    bool TryDownload(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            var r = doc.RootElement;
            string Str(string name) => r.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
            switch (Str("type"))
            {
                case "download": downloads.Add(Str("key"), Str("url"), Str("title")); return true;
                case "downloads": downloads.Publish(true); return true;
                case "dl-cancel": downloads.Cancel(Str("key")); return true;
                case "dl-delete": downloads.Delete(Str("key")); return true;
                case "dl-folder": downloads.OpenFolder(); return true;
                case "library-folder-get":
                    Send(new { type = "library-folder", path = Backend.SharedPath, missing = Backend.SharedMissing });
                    return true;
                case "library-folder":
                    try { Backend.UseFolder(Str("path")); }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
                    {
                        Send(new { type = "library-folder", path = Backend.SharedPath, error = "Can't use that folder: " + ex.Message });
                        return true;
                    }
                    Process.Start(new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false });   // start again with the new library
                    Close();
                    return true;
                case "prefetch":   // details opened: start loading the beginning so Play is instant
                    if (downloads.LocalFile(Str("key")) == null) VideoCache.Prefetch(Str("url"));
                    return true;
                default: return false;
            }
        }
        catch (JsonException) { return false; }
    }

    static bool TryApi(string json, out long id, out string fn, out string args)
    {
        id = 0; fn = args = "";
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("type", out var t) || t.GetString() != "api") return false;
            id = root.GetProperty("id").GetInt64();
            fn = root.GetProperty("fn").GetString() ?? "";
            args = root.TryGetProperty("args", out var a) && a.ValueKind == JsonValueKind.Array ? a.GetRawText() : "[]";
            return true;
        }
        catch (Exception ex) when (ex is JsonException or KeyNotFoundException or InvalidOperationException) { return false; }
    }

    /// Message back to the page (progress, ended, closed). The page reads it as event.data.
    void Send(object msg)
    {
        if (IsDisposed || !IsHandleCreated) return;   // also called from download threads, maybe before the window exists
        if (InvokeRequired) { BeginInvoke(() => Send(msg)); return; }
        if (web.CoreWebView2 is null) return;
        web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(msg, PlayRequest.Json));
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keys)
    {
        switch (keys)
        {
            case Keys.F5: web.CoreWebView2?.Reload(); return true;
            case Keys.F11: ToggleFullScreen(); return true;
        }
        return base.ProcessCmdKey(ref msg, keys);
    }

    void ToggleFullScreen()
    {
        bool full = FormBorderStyle != FormBorderStyle.None;
        WindowState = FormWindowState.Normal;   // needed so the border change applies cleanly
        FormBorderStyle = full ? FormBorderStyle.None : FormBorderStyle.Sizable;
        WindowState = FormWindowState.Maximized;
    }

    internal static void OpenOutside(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https" or "vlc")) return;
        try { Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true }); } catch { /* no app for this link */ }
    }
}

public record Sub(string Label, string Url);

// Res: "4K" / "1080P"..., Lite: the 720p copy, Next: the video after this one (loaded early).
public record PlayRequest(string Type, string Url, string Key, string Title, double Start, Sub[]? Subs,
                          string? Res = null, string? Lite = null, PlayRequest? Next = null)
{
    public static readonly JsonSerializerOptions Json = new() { PropertyNameCaseInsensitive = true, PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
}
