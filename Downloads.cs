using System.Diagnostics;
using System.Net;
using System.Text.Json;

namespace OpenFlix;

/// Downloads videos to Downloads\OpenFlix, one at a time (gentle on the NAS). A broken download picks up where it
/// stopped (also after closing the app). Downloaded videos play from the PC, so they work offline and never buffer.
public sealed class Downloads
{
    public static readonly string Folder =
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads", "OpenFlix");
    static readonly string ListFile = Path.Combine(Backend.LocalDir, "downloads.json");   // per PC: the files are on this PC
    static readonly HttpClient http = new() { Timeout = Timeout.InfiniteTimeSpan };   // movies take a while; stalls are caught below

    // State: queued, downloading, done, failed, cancelled
    public record Item(string Key, string Url, string Title, string Path, string State, long Got = 0, long Size = 0, string? Error = null);

    readonly Dictionary<string, Item> items = new();
    readonly Dictionary<string, CancellationTokenSource> running = new();
    readonly SemaphoreSlim one = new(1);
    readonly Action<object> send;
    DateTime lastSent;

    public Downloads(Action<object> send)
    {
        this.send = send;
        try
        {
            foreach (var it in JsonSerializer.Deserialize<Item[]>(File.ReadAllText(ListFile)) ?? Array.Empty<Item>())
                items[it.Key] = it;
        }
        catch (Exception e) when (e is IOException or JsonException) { }
        // Unfinished ones from last time carry on.
        foreach (var it in items.Values.Where(i => i.State is "queued" or "downloading").ToList()) Start(it.Key);
    }

    /// The file to play instead of the network link, if this video was downloaded.
    public string? LocalFile(string key)
    {
        lock (items) return items.TryGetValue(key, out var it) && it.State == "done" && File.Exists(it.Path) ? it.Path : null;
    }

    public void Add(string key, string url, string title)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https" or "file")) return;
        lock (items)
        {
            if (items.TryGetValue(key, out var old) && (old.State is "queued" or "downloading" || LocalFile(key) != null)) return;
            var ext = Path.GetExtension(Uri.UnescapeDataString(u.AbsolutePath));
            items[key] = new Item(key, url, title, old?.Path ?? FreeName(title, ext), "queued");
        }
        Save();
        Start(key);
    }

    public void Cancel(string key)
    {
        lock (items) if (running.TryGetValue(key, out var c)) c.Cancel();
        Update(key, it => it.State is "queued" or "downloading" ? it with { State = "cancelled" } : it);
    }

    /// Removes it from the list and deletes the file from the PC.
    public void Delete(string key)
    {
        Cancel(key);
        Item? it;
        lock (items) { items.Remove(key, out it); }
        if (it != null) { TryDelete(it.Path); TryDelete(it.Path + ".part"); }
        Save();
        Publish(true);
    }

    public void OpenFolder()
    {
        Directory.CreateDirectory(Folder);
        Process.Start(new ProcessStartInfo(Folder) { UseShellExecute = true });
    }

    /// Sends the whole list to the page: {type:'downloads', items:[...]}
    public void Publish(bool now)
    {
        if (!now && DateTime.Now - lastSent < TimeSpan.FromSeconds(1)) return;
        lastSent = DateTime.Now;
        object[] list;
        lock (items) list = items.Values.Select(i => (object)new { key = i.Key, url = i.Url, title = i.Title, state = i.State, got = i.Got, size = i.Size, error = i.Error, path = i.Path }).ToArray();
        send(new { type = "downloads", items = list });
    }

    void Start(string key)
    {
        var cts = new CancellationTokenSource();
        lock (items) running[key] = cts;
        _ = Task.Run(async () =>
        {
            await one.WaitAsync();
            try { await Run(key, cts.Token); }
            finally { one.Release(); lock (items) if (running.TryGetValue(key, out var c) && c == cts) running.Remove(key); }
        });
        Publish(true);
    }

    async Task Run(string key, CancellationToken ct)
    {
        for (int attempt = 1; ; attempt++)
        {
            Item? cur;
            lock (items) items.TryGetValue(key, out cur);
            if (cur is null || cur.State is not ("queued" or "downloading")) return;
            var it = cur;
            try
            {
                Update(key, i => i with { State = "downloading", Error = null });
                await Fetch(it, ct);
                return;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                TryDelete(it.Path + ".part");
                Update(key, i => i with { Got = 0 });
                return;
            }
            catch (Exception e) when (e is HttpRequestException or IOException or OperationCanceledException or UnauthorizedAccessException)
            {
                if (attempt >= 5 || e.Message.StartsWith("Not enough space"))
                {
                    Update(key, i => i with { State = "failed", Error = e.Message });
                    return;
                }
                Update(key, i => i with { Error = $"Connection lost, trying again ({attempt} of 5)..." });
                try { await Task.Delay(TimeSpan.FromSeconds(5 * attempt), ct); }   // then resume from where it stopped
                catch (OperationCanceledException) { return; }
            }
        }
    }

    async Task Fetch(Item it, CancellationToken ct)
    {
        Directory.CreateDirectory(Folder);
        var part = it.Path + ".part";
        long have = File.Exists(part) ? new FileInfo(part).Length : 0;
        long size;
        Stream src;
        HttpResponseMessage? res = null;
        var u = new Uri(it.Url);
        if (u.IsFile)   // a network or PC folder: copy the file, carrying on from where it stopped
        {
            var fs = new FileStream(u.LocalPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 1 << 20, useAsync: true);
            size = fs.Length;
            if (have > size) have = 0;
            fs.Seek(have, SeekOrigin.Begin);
            src = fs;
        }
        else
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, it.Url);
            if (have > 0) req.Headers.Range = new System.Net.Http.Headers.RangeHeaderValue(have, null);
            res = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
            if (have > 0 && res.StatusCode != HttpStatusCode.PartialContent) have = 0;   // server can't resume: start over
            if (!res.IsSuccessStatusCode) { res.Dispose(); throw new HttpRequestException($"The server answered HTTP {(int)res.StatusCode}."); }
            size = res.Content.Headers.ContentRange?.Length ?? (res.Content.Headers.ContentLength is long n ? n + have : 0);
            src = await res.Content.ReadAsStreamAsync(ct);
        }
        using var _res = res;
        await using var _src = src;

        var free = new DriveInfo(Path.GetPathRoot(Path.GetFullPath(Folder))!).AvailableFreeSpace;
        if (size > 0 && size - have > free - (500L << 20))   // keep 500 MB spare
            throw new IOException($"Not enough space: needs {Gb(size - have)}, the drive has {Gb(free)} free.");

        await using (var dst = new FileStream(part, have > 0 ? FileMode.Append : FileMode.Create, FileAccess.Write, FileShare.Read))
        {
            var buf = new byte[1 << 20];
            long got = have;
            Update(it.Key, i => i with { Got = got, Size = size });
            while (true)
            {
                // A stalled connection (no data for 60 s) counts as dropped, so it gets resumed.
                using var stall = CancellationTokenSource.CreateLinkedTokenSource(ct);
                stall.CancelAfter(TimeSpan.FromSeconds(60));
                int read = await src.ReadAsync(buf, stall.Token);
                if (read == 0) break;
                await dst.WriteAsync(buf.AsMemory(0, read), ct);
                got += read;
                Update(it.Key, i => i with { Got = got }, quiet: true);
            }
            if (size > 0 && got < size) throw new IOException("The connection closed early.");
        }
        File.Move(part, it.Path, overwrite: true);
        Update(it.Key, i => i with { State = "done", Error = null, Size = new FileInfo(it.Path).Length, Got = new FileInfo(it.Path).Length });
    }

    void Update(string key, Func<Item, Item> change, bool quiet = false)
    {
        lock (items)
        {
            if (!items.TryGetValue(key, out var it)) return;
            items[key] = change(it);
        }
        if (!quiet) Save();
        Publish(!quiet);
    }

    void Save()
    {
        try
        {
            Item[] list;
            lock (items) list = items.Values.ToArray();
            File.WriteAllText(ListFile + ".tmp", JsonSerializer.Serialize(list));
            File.Move(ListFile + ".tmp", ListFile, overwrite: true);
        }
        catch (IOException) { }
    }

    string FreeName(string title, string ext)
    {
        var clean = string.Concat(title.Select(c => Path.GetInvalidFileNameChars().Contains(c) ? '_' : c)).Trim().TrimEnd('.');
        if (clean == "") clean = "Video";
        if (clean.Length > 120) clean = clean[..120];
        var taken = items.Values.Select(i => i.Path).ToHashSet(StringComparer.OrdinalIgnoreCase);
        for (int k = 1; ; k++)
        {
            var p = Path.Combine(Folder, (k == 1 ? clean : $"{clean} ({k})") + ext);
            if (!File.Exists(p) && !taken.Contains(p)) return p;
        }
    }

    static string Gb(long b) => $"{b / 1073741824.0:0.0} GB";
    static void TryDelete(string p) { try { File.Delete(p); } catch (IOException) { } catch (UnauthorizedAccessException) { } }
}
