namespace OpenFlix;

static class Program
{
    [STAThread]
    static void Main()
    {
        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm());
    }

    /// A file shipped with the app. Inside the single OpenFlix.exe it's unpacked to a temp folder (AppContext.BaseDirectory);
    /// anything the build left beside the exe is found there instead.
    public static string AppFile(params string[] parts)
    {
        var rel = Path.Combine(parts);
        foreach (var dir in new[] { AppContext.BaseDirectory, Path.GetDirectoryName(Environment.ProcessPath) ?? "" })
        {
            var p = Path.Combine(dir, rel);
            if (File.Exists(p) || Directory.Exists(p)) return p;
        }
        return Path.Combine(AppContext.BaseDirectory, rel);
    }
}
