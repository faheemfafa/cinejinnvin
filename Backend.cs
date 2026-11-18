using System.Collections.Concurrent;
using System.Net;
using System.Text;
using System.Text.Json;
using Jint;

namespace OpenFlix;

/// Runs the same Code.gs as the Google version (with backend\shim.js standing in for Google's services),
/// but on this PC: it reads the NAS directly and keeps sources, index and covers in %AppData%\OpenFlix.
public sealed class Backend
{
    public static readonly string DataDir =
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "OpenFlix");

    // Two lanes, so opening folders stays quick while a long index rebuild runs.
    static readonly HashSet<string> BrowseCalls = new() { "fetchDirectoryContents", "searchArchive", "getSubtitle", "getMovieInfo" };
    readonly Lane main, browse;

    public Backend()
    {
        Directory.CreateDirectory(DataDir);
        var script = File.ReadAllText(Program.AppFile("backend", "shim.js")) + "\n" + File.ReadAllText(Program.AppFile("backend", "Code.gs"));
        main = new Lane(script);
        browse = new Lane(script);
        // "Rebuild nightly": a minute after start, rebuild if the index is more than a day old.
        _ = Task.Delay(TimeSpan.FromMinutes(1)).ContinueWith(_ => main.Run(0, "__daily", "[]"));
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
            if (!Uri.TryCreate(r.Url, UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https"))
                return new { code = 599, error = "Only http(s) links are supported." };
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
