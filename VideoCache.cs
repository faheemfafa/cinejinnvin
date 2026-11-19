using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace OpenFlix;

/// Fast streaming: downloads a video over several connections at once (many servers limit each connection's speed),
/// in 4 MB pieces, into a cache folder on this PC, staying up to 1 GB ahead of what's playing. VLC reads from the cache
/// (see Reader), so short Wi-Fi drops go unnoticed and going back is instant. Pieces stay cached for next time.
///
/// Prefetch() loads the first pieces (and the last one, where many files keep their index) while you read a movie's
/// details, so Play starts at once.
public sealed class VideoCache : IDisposable
{
    const int Piece = 4 << 20;
    const int MaxConnections = 6;
    const int AheadPieces = 256;          // 1 GB ahead while playing
    const int PrefetchPieces = 16;        // 64 MB from the start while you read the details
    static readonly string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OpenFlix", "cache");
    static readonly HttpClient http = new(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None }) { Timeout = Timeout.InfiniteTimeSpan };
    static VideoCache? prefetching;
    static string prefetchWanted = "";
    static readonly object prefetchLock = new();
    static readonly HashSet<string> live = new();   // folders in use: never cleaned up

    public string Url { get; }
    public long Length { get; }
    readonly string dir;
    readonly int pieces;
    readonly bool[] have, busy;
    readonly CancellationTokenSource stop = new();
    readonly SemaphoreSlim arrived = new(0);
    volatile int limit;                    // connections allowed now (drops when the server says 429)
    volatile bool playing;
    long readPos;                          // where VLC is reading
    long bytesWindow; DateTime windowStart = DateTime.Now; double mbps;
    public volatile string Problem = "";   // shown in the player, e.g. while the server doesn't answer

    VideoCache(string url, long length, bool play)
    {
        Url = url; Length = length; playing = play;
        limit = play ? MaxConnections : 3;
        pieces = (int)((length + Piece - 1) / Piece);
        have = new bool[pieces]; busy = new bool[pieces];
        dir = Path.Combine(Root, Hash(url));
        Directory.CreateDirectory(dir);
        lock (live) live.Add(dir);
        Directory.SetLastWriteTime(dir, DateTime.Now);   // "recently used", for the clean-up
        foreach (var f in Directory.GetFiles(dir, "*.bin"))   // pieces cached last time
            if (int.TryParse(Path.GetFileNameWithoutExtension(f), out var i) && i < pieces && new FileInfo(f).Length == PieceSize(i)) have[i] = true;
        for (int w = 0; w < MaxConnections; w++) { int id = w; _ = Task.Run(() => Worker(id)); }
    }

    /// For playing: the prefetched cache if it's this video, otherwise a new one. Null if the server can't send
    /// parts of a file (then VLC streams the link directly, as before).
    public static async Task<VideoCache?> ForPlaying(string url)
    {
        lock (prefetchLock)
        {
            prefetchWanted = "";
            if (prefetching is { } p && p.Url == url) { prefetching = null; p.playing = true; p.limit = MaxConnections; return p; }
            prefetching?.Dispose(); prefetching = null;   // free the connections for what's playing
        }
        return await Open(url, true);
    }

    /// Starts loading the beginning of a video in the background (one at a time; a newer one replaces it).
    public static void Prefetch(string url)
    {
        lock (prefetchLock)
        {
            if (prefetching?.Url == url || prefetchWanted == url) return;
            prefetching?.Dispose(); prefetching = null;
            prefetchWanted = url;
        }
        _ = Task.Run(async () =>
        {
            var c = await Open(url, false);
            if (c == null) return;
            lock (prefetchLock)
            {
                if (prefetchWanted != url || prefetching != null) { c.Dispose(); return; }   // another one was asked for meanwhile
                prefetching = c;
            }
        });
    }

    static async Task<VideoCache?> Open(string url, bool play)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https")) return null;
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, u);
            req.Headers.Range = new System.Net.Http.Headers.RangeHeaderValue(0, 0);
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            using var res = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
            if (res.StatusCode != HttpStatusCode.PartialContent || res.Content.Headers.ContentRange?.Length is not long len || len < Piece) return null;
            Trim();
            return new VideoCache(url, len, play);
        }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException or IOException) { return null; }
    }

    public Stream NewReader() => new Reader(this);

    /// Shown in the player: download speed and how much is ready ahead.
    public string Status
    {
        get
        {
            long ready = 0;
            lock (have)
                for (int i = (int)(Interlocked.Read(ref readPos) / Piece); i < pieces && have[i]; i++) ready += PieceSize(i);
            return $"{mbps:0.0} MB/s over {limit} connections · {(ready >= 1 << 30 ? $"{ready / 1073741824.0:0.0} GB" : $"{ready >> 20} MB")} ready";
        }
    }

    long PieceSize(int i) => Math.Min(Piece, Length - (long)i * Piece);

    /// The next piece to fetch: the first missing one from where VLC reads, plus the last piece (file index).
    int Next()
    {
        lock (have)
        {
            if (!have[pieces - 1] && !busy[pieces - 1]) return pieces - 1;
            int from = (int)(Interlocked.Read(ref readPos) / Piece);
            int to = playing ? Math.Min(pieces, from + AheadPieces) : Math.Min(pieces, PrefetchPieces);
            if (!playing) from = 0;
            for (int i = from; i < to; i++) if (!have[i] && !busy[i]) return i;
            return -1;
        }
    }

    async Task Worker(int id)
    {
        int fails = 0;
        while (!stop.IsCancellationRequested)
        {
            int i = id < limit ? Next() : -1;
            if (i < 0) { try { await Task.Delay(250, stop.Token); } catch (OperationCanceledException) { return; } continue; }
            lock (have) busy[i] = true;
            try
            {
                await Fetch(i);
                fails = 0; Problem = "";
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested) { return; }
            catch (Exception e) when (e is HttpRequestException or IOException or OperationCanceledException)
            {
                fails++;
                if (fails >= 3) Problem = "Waiting for the server: " + e.Message;
                try { await Task.Delay(TimeSpan.FromSeconds(Math.Min(10, fails)), stop.Token); } catch (OperationCanceledException) { return; }
            }
            finally { lock (have) busy[i] = false; }
        }
    }

    async Task Fetch(int i)
    {
        long a = (long)i * Piece, size = PieceSize(i);
        using var req = new HttpRequestMessage(HttpMethod.Get, Url);
        req.Headers.Range = new System.Net.Http.Headers.RangeHeaderValue(a, a + size - 1);
        using var stall = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        stall.CancelAfter(TimeSpan.FromSeconds(30));   // a piece that takes over 30 s is retried
        using var res = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, stall.Token);
        if (res.StatusCode is HttpStatusCode.TooManyRequests or HttpStatusCode.ServiceUnavailable)
        {
            if (limit > 1) limit--;   // the server wants fewer connections
            throw new HttpRequestException($"the server is busy (HTTP {(int)res.StatusCode})");
        }
        if (res.StatusCode != HttpStatusCode.PartialContent) throw new HttpRequestException($"HTTP {(int)res.StatusCode}");

        var tmp = Path.Combine(dir, $"{i}.{Guid.NewGuid():N}.tmp");
        try
        {
            await using (var src = await res.Content.ReadAsStreamAsync(stall.Token))
            await using (var dst = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 16, true))
            {
                var buf = new byte[1 << 16];
                long got = 0;
                int n;
                while ((n = await src.ReadAsync(buf, stall.Token)) > 0)
                {
                    await dst.WriteAsync(buf.AsMemory(0, n), stall.Token);
                    got += n;
                    Count(n);
                }
                if (got != size) throw new IOException("the piece came back incomplete");
            }
            File.Move(tmp, Path.Combine(dir, $"{i}.bin"), overwrite: true);
        }
        finally { if (File.Exists(tmp)) File.Delete(tmp); }
        lock (have) have[i] = true;
        arrived.Release();
    }

    void Count(int n)
    {
        lock (stop)
        {
            bytesWindow += n;
            var sec = (DateTime.Now - windowStart).TotalSeconds;
            if (sec >= 3) { mbps = bytesWindow / 1048576.0 / sec; bytesWindow = 0; windowStart = DateTime.Now; }
        }
    }

    /// Waits until piece i is on disk (or the cache is closed). False = closed.
    bool WaitFor(int i)
    {
        while (true)
        {
            lock (have) if (have[i]) return true;
            if (stop.IsCancellationRequested) return false;
            arrived.Wait(200);
        }
    }

    /// Keeps the cache under 20 GB (or a quarter of the free space, if less); the least recently played go first.
    static void Trim()
    {
        try
        {
            Directory.CreateDirectory(Root);
            long free = new DriveInfo(Path.GetPathRoot(Root)!).AvailableFreeSpace;
            long budget = Math.Min(20L << 30, free / 4);
            var dirs = new DirectoryInfo(Root).GetDirectories().OrderByDescending(d => d.LastWriteTime).ToList();
            long total = 0;
            foreach (var d in dirs)
            {
                lock (live) if (live.Contains(d.FullName)) continue;
                long size = d.GetFiles().Sum(f => f.Length);
                total += size;
                if (total > budget && DateTime.Now - d.LastWriteTime > TimeSpan.FromMinutes(5)) d.Delete(true);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    static string Hash(string s) => Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes(s)))[..20];

    public void Dispose()
    {
        if (stop.IsCancellationRequested) return;
        stop.Cancel(); arrived.Release();
        lock (live) live.Remove(dir);
    }

    /// What VLC reads: a normal seekable file that waits for pieces still on the way.
    sealed class Reader : Stream
    {
        readonly VideoCache c;
        long pos;
        int openPiece = -1;
        FileStream? file;

        public Reader(VideoCache c) { this.c = c; }

        public override bool CanRead => true;
        public override bool CanSeek => true;
        public override bool CanWrite => false;
        public override long Length => c.Length;
        public override long Position { get => pos; set => Seek(value, SeekOrigin.Begin); }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (pos >= c.Length || count == 0) return 0;
            int i = (int)(pos / Piece);
            Interlocked.Exchange(ref c.readPos, pos);
            if (!c.WaitFor(i)) return 0;
            if (openPiece != i)
            {
                file?.Dispose();
                file = new FileStream(Path.Combine(c.dir, $"{i}.bin"), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                openPiece = i;
            }
            long inPiece = pos - (long)i * Piece;
            file!.Position = inPiece;
            int n = file.Read(buffer, offset, (int)Math.Min(count, c.PieceSize(i) - inPiece));
            pos += n;
            return n;
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            pos = Math.Clamp(origin switch { SeekOrigin.Current => pos + offset, SeekOrigin.End => c.Length + offset, _ => offset }, 0, c.Length);
            Interlocked.Exchange(ref c.readPos, pos);
            return pos;
        }

        public override void Flush() { }
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        protected override void Dispose(bool disposing) { file?.Dispose(); file = null; base.Dispose(disposing); }
    }
}
