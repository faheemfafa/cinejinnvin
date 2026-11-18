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
    static readonly HttpClient http = new(new HttpClientHandler
    {
        AllowAutoRedirect = true,
        AutomaticDecompression = DecompressionMethods.All,
    }) { Timeout = TimeSpan.FromSeconds(30) };

    static Host() => Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);   // windows-1256 etc. listing pages

    record Req(string Url, Dictionary<string, string>? Headers);
    static readonly JsonSerializerOptions Json = new() { PropertyNameCaseInsensitive = true };

    /// [{url, headers}] -> [{code, text, b64?} | {code: 599, error}], 8 at a time.
    public string fetchAll(string reqsJson)
    {
        var reqs = JsonSerializer.Deserialize<Req[]>(reqsJson, Json) ?? Array.Empty<Req>();
        using var gate = new SemaphoreSlim(8);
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
            using var res = await http.SendAsync(msg);
            var bytes = await res.Content.ReadAsByteArrayAsync();
            Encoding enc;
            try { enc = Encoding.GetEncoding(res.Content.Headers.ContentType?.CharSet?.Trim('"') ?? "utf-8"); }
            catch (ArgumentException) { enc = Encoding.UTF8; }
            // shortcut: raw bytes only for subtitle files (the only binary Code.gs reads); add more types if Code.gs ever needs them.
            bool sub = u.AbsolutePath.EndsWith(".srt", StringComparison.OrdinalIgnoreCase) || u.AbsolutePath.EndsWith(".vtt", StringComparison.OrdinalIgnoreCase);
            return new { code = (int)res.StatusCode, text = enc.GetString(bytes), b64 = sub ? Convert.ToBase64String(bytes) : null };
        }
        catch (Exception e)
        {
            return new { code = 599, error = e is TaskCanceledException ? "timed out" : e.Message };
        }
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
