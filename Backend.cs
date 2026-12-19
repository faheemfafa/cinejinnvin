using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using Jint;

namespace OpenFlix;

/// Runs the same Code.gs as the Google version (with backend\shim.js standing in for Google's services),
/// but on this PC: it reads the NAS directly and keeps sources, index, covers and profiles in the library folder.
public sealed class Backend
{
    /// This PC's own files: downloads list, player settings, and which library folder to use.
    public static readonly string LocalDir =
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "OpenFlix");
    static readonly string PointerFile = Path.Combine(LocalDir, "library-folder.txt");
    /// The shared library folder chosen in Settings ("" = this PC only).
    public static readonly string SharedPath;
    /// Where sources, index, covers and profiles live: the shared folder, or LocalDir.
    public static readonly string DataDir;
    /// The shared folder is set but can't be reached right now (NAS off): this PC's own copy is used meanwhile.
    public static readonly bool SharedMissing;

    static Backend()
    {
        Directory.CreateDirectory(LocalDir);
        SharedPath = File.Exists(PointerFile) ? File.ReadAllText(PointerFile).Trim() : "";
        SharedMissing = SharedPath != "" && !Directory.Exists(SharedPath);
        DataDir = SharedPath != "" && !SharedMissing ? SharedPath : LocalDir;
    }

    /// Settings → Library folder. Checks the folder can be written, gives an empty one a copy of the current library
    /// (so the first PC fills it and the others join it), and remembers it. "" = back to this PC only. Takes effect on restart.
    public static void UseFolder(string path)
    {
        path = path.Trim();
        if (path != "")
        {
            Directory.CreateDirectory(path);
            var probe = Path.Combine(path, ".openflix-write-test");
            File.WriteAllText(probe, "ok");   // throws if this PC can't write there
            File.Delete(probe);
            if (!File.Exists(Path.Combine(path, "settings.json")))
                foreach (var f in Directory.GetFiles(DataDir, "*.json"))
                {
                    var name = Path.GetFileName(f);
                    if (name == "settings.json" || name.StartsWith("tab-")) File.Copy(f, Path.Combine(path, name), overwrite: false);
                }
        }
        File.WriteAllText(PointerFile, path);
    }

    // Two lanes, so opening folders stays quick while a long index rebuild runs.
    static readonly HashSet<string> BrowseCalls = new() { "fetchDirectoryContents", "searchArchive", "getSubtitle", "getMovieInfo", "searchTitles" };
    readonly Lane main, browse;

    public Backend()
    {
        var script = File.ReadAllText(Program.AppFile("backend", "shim.js")) + "\n" + File.ReadAllText(Program.AppFile("backend", "Code.gs"));
        main = new Lane(script);
        browse = new Lane(script);
        // "Rebuild nightly": a minute after start, rebuild if the index is more than a day old.
        // Then once a minute, carry on a scan that stopped at its time limit (Code.gs's continueIndex).
        _ = Task.Run(async () =>
        {
            await Task.Delay(TimeSpan.FromMinutes(1));
            await main.Run(0, "__daily", "[]");
            while (true)
            {
                await Task.Delay(TimeSpan.FromMinutes(1));
                await main.Run(0, "__continue", "[]");
            }
        });
    }

    /// Returns the reply for the page as JSON text: { type:'api', id, ok, result | error }.
    public Task<string> Call(long id, string fn, string argsJson) => (BrowseCalls.Contains(fn) ? browse : main).Run(id, fn, argsJson);

    /// One JavaScript engine on its own thread; calls run one at a time, like the Apps Script lock.
    sealed class Lane
    {
        readonly BlockingCollection<Action> queue = new();
        Engine? engine;
        Exception? startError;

        public Lane(string script)
        {
            new Thread(() =>
            {
                try
                {
                    engine = new Engine();
                    engine.SetValue("__host", new Host());
                    engine.Execute(script);
                }
                catch (Exception e) { startError = e; }
                foreach (var job in queue.GetConsumingEnumerable()) job();
            }) { IsBackground = true, Name = "OpenFlix backend" }.Start();
        }

        public Task<string> Run(long id, string fn, string argsJson)
        {
            var done = new TaskCompletionSource<string>();
            queue.Add(() =>
            {
                try
                {
                    if (startError != null) throw new Exception("The app's engine didn't start: " + startError.Message);
                    done.SetResult(engine!.Invoke("__call", id, fn, argsJson).AsString());
                }
                catch (Exception e)
                {
                    done.SetResult(JsonSerializer.Serialize(new { type = "api", id, ok = false, error = e.Message }));
                }
            });
            return done.Task;
        }
    }
}

/// What shim.js can ask of the PC. Lower-case names because JavaScript calls them as __host.fetchAll(...).
public sealed class Host
{
    static readonly HttpClient http = Client(true), noRedirect = Client(false);   // no-redirect: "Check links" reports moved files
    static HttpClient Client(bool follow) => new(new HttpClientHandler
    {
        AllowAutoRedirect = follow,
        AutomaticDecompression = DecompressionMethods.All,
    }) { Timeout = TimeSpan.FromSeconds(30) };
    const int MaxBody = 8 << 20;   // never pull a whole movie: a server that ignores "Range" is cut off at 8 MB

    static Host() => Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);   // windows-1256 etc. listing pages

    record Req(string Url, Dictionary<string, string>? Headers, bool Follow = true);
    static readonly JsonSerializerOptions Json = new() { PropertyNameCaseInsensitive = true };

    public void sleep(double ms) => Thread.Sleep(TimeSpan.FromMilliseconds(Math.Clamp(ms, 0, 30000)));

    /// [{url, headers}] -> [{code, text, b64?} | {code: 599, error}], 4 at a time (file servers limit fast visitors).
    public string fetchAll(string reqsJson)
    {
        var reqs = JsonSerializer.Deserialize<Req[]>(reqsJson, Json) ?? Array.Empty<Req>();
        using var gate = new SemaphoreSlim(4);
        var jobs = reqs.Select(async r =>
        {
            await gate.WaitAsync();
            try { return await Fetch(r); } finally { gate.Release(); }
        });
        return JsonSerializer.Serialize(Task.WhenAll(jobs).GetAwaiter().GetResult());
    }

    static async Task<object> Fetch(Req r)
    {
        try
        {
            if (!Uri.TryCreate(r.Url, UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https" or "file"))
                return new { code = 599, error = "Only http(s) links and folders are supported." };
            if (u.IsFile) return Local(u);
            using var msg = new HttpRequestMessage(HttpMethod.Get, u);
            foreach (var h in r.Headers ?? new Dictionary<string, string>()) msg.Headers.TryAddWithoutValidation(h.Key, h.Value);
            using var res = await (r.Follow ? http : noRedirect).SendAsync(msg, HttpCompletionOption.ResponseHeadersRead);
            var bytes = await ReadUpTo(res.Content, MaxBody);
            var headers = res.Headers.Concat(res.Content.Headers).ToDictionary(h => h.Key, h => string.Join(", ", h.Value), StringComparer.OrdinalIgnoreCase);
            var type = res.Content.Headers.ContentType?.MediaType ?? "";
            bool binary = type.StartsWith("video/") || type.StartsWith("audio/") || type == "application/octet-stream";
            Encoding enc;
            try { enc = Encoding.GetEncoding(res.Content.Headers.ContentType?.CharSet?.Trim('"') ?? "utf-8"); }
            catch (ArgumentException) { enc = Encoding.UTF8; }
            // shortcut: raw bytes only for subtitle files (the only binary Code.gs reads); add more types if Code.gs ever needs them.
            bool sub = u.AbsolutePath.EndsWith(".srt", StringComparison.OrdinalIgnoreCase) || u.AbsolutePath.EndsWith(".vtt", StringComparison.OrdinalIgnoreCase);
            return new { code = (int)res.StatusCode, text = binary && !sub ? "" : enc.GetString(bytes), len = bytes.Length, headers,
                         b64 = sub ? Convert.ToBase64String(bytes) : null };
        }
        catch (Exception e)
        {
            return new { code = 599, error = e is TaskCanceledException ? "timed out" : e.Message };
        }
    }

    /// A network or PC folder (file://NAS/Movies/ = \\NAS\Movies) as the same kind of listing page a web server sends:
    /// "<a href="Name/">" lines with a date and size, so Code.gs reads it unchanged. Files: their text (subtitles as bytes).
    static object Local(Uri u)
    {
        var path = u.LocalPath;
        try
        {
            if (Directory.Exists(path))
            {
                var d = new DirectoryInfo(path);
                var html = new StringBuilder("<pre>\n");
                string Line(FileSystemInfo x, string slash, string size) =>
                    $"<a href=\"{Uri.EscapeDataString(x.Name)}{slash}\">{WebUtility.HtmlEncode(x.Name)}{slash}</a>  " +
                    $"{x.LastWriteTime.ToString("dd-MMM-yyyy HH:mm", CultureInfo.InvariantCulture)}  {size}\n";
                bool Shown(FileSystemInfo x) => !x.Name.StartsWith('.') && !x.Attributes.HasFlag(FileAttributes.Hidden) && !x.Attributes.HasFlag(FileAttributes.System);
                foreach (var x in d.EnumerateDirectories().Where(Shown).OrderBy(x => x.Name, StringComparer.OrdinalIgnoreCase)) html.Append(Line(x, "/", "-"));
                foreach (var x in d.EnumerateFiles().Where(Shown).OrderBy(x => x.Name, StringComparer.OrdinalIgnoreCase)) html.Append(Line(x, "", x.Length.ToString(CultureInfo.InvariantCulture)));
                return new { code = 200, text = html.Append("</pre>").ToString() };
            }
            if (!File.Exists(path)) return new { code = 404, text = "" };
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            var bytes = new byte[(int)Math.Min(fs.Length, MaxBody)];
            fs.ReadExactly(bytes);
            bool sub = path.EndsWith(".srt", StringComparison.OrdinalIgnoreCase) || path.EndsWith(".vtt", StringComparison.OrdinalIgnoreCase);
            return new { code = 200, text = sub ? "" : Encoding.UTF8.GetString(bytes), b64 = sub ? Convert.ToBase64String(bytes) : null };
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return new { code = 599, error = e.Message };
        }
    }

    static async Task<byte[]> ReadUpTo(HttpContent content, int max)
    {
        await using var s = await content.ReadAsStreamAsync();
        using var ms = new MemoryStream();
        var buf = new byte[81920];
        int n;
        while (ms.Length < max && (n = await s.ReadAsync(buf.AsMemory(0, (int)Math.Min(buf.Length, max - ms.Length)))) > 0) ms.Write(buf, 0, n);
        return ms.ToArray();
    }

    public string load(string name)
    {
        var p = PathFor(name);
        return File.Exists(p) ? File.ReadAllText(p) : "";
    }

    /// Changes when the file changes (also when another PC writes it), so shim.js knows to read it again.
    public string stamp(string name)
    {
        var f = new FileInfo(PathFor(name));
        return f.Exists ? f.LastWriteTimeUtc.Ticks + ":" + f.Length : "";
    }

    /// One lock for the library, like Apps Script's script lock, kept as a file in the library folder so it also holds
    /// between PCs. A lock left behind by a crash is taken over (same PC: that app is gone; any PC: after 10 minutes).
    static string LockFile => Path.Combine(Backend.DataDir, "lock.txt");
    public bool tryLock(double ms)
    {
        var until = DateTime.UtcNow.AddMilliseconds(Math.Clamp(ms, 0, 60000));
        while (true)
        {
            try
            {
                using (var f = new FileStream(LockFile, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    f.Write(Encoding.UTF8.GetBytes($"{Environment.MachineName}|{Environment.ProcessId}|{DateTime.UtcNow.Ticks}"));
                return true;
            }
            catch (IOException) when (File.Exists(LockFile))
            {
                if (Stale()) try { File.Delete(LockFile); } catch (IOException) { }   // the next try takes it
            }
            if (DateTime.UtcNow >= until) return false;
            Thread.Sleep(250);
        }
    }

    public void unlock() { try { File.Delete(LockFile); } catch (IOException) { } }

    static bool Stale()
    {
        try
        {
            var p = File.ReadAllText(LockFile).Split('|');
            if (p.Length != 3 || !long.TryParse(p[2], out var ticks)) return true;
            if (DateTime.UtcNow - new DateTime(ticks, DateTimeKind.Utc) > TimeSpan.FromMinutes(10)) return true;
            if (p[0] != Environment.MachineName || !int.TryParse(p[1], out var pid)) return false;
            if (pid == Environment.ProcessId) return false;   // ours: wait for it
            try { return Process.GetProcessById(pid).HasExited; } catch (ArgumentException) { return true; }   // that app isn't running any more
        }
        catch (IOException) { return false; }   // being written or deleted right now: try again shortly
    }

    public void save(string name, string text)
    {
        var p = PathFor(name);
        File.WriteAllText(p + ".tmp", text);   // write then swap, so a crash can't leave half a file
        File.Move(p + ".tmp", p, overwrite: true);
    }

    static string PathFor(string name)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(name, "^[A-Za-z0-9_-]{1,60}$")) throw new ArgumentException("Bad file name.");
        return Path.Combine(Backend.DataDir, name + ".json");
    }
}
