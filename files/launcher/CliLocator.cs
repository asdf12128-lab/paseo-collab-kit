// Finds the current Codex and Claude CLIs. Their folders change on every app update, so callers look
// them up each time instead of storing a path. Shared by Paseo-Collab.exe and the CLI shims.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using Microsoft.Win32;

static class CliLocator
{
    /// <summary>Product name stamped on the shims, so a PATH lookup never mistakes one for the real CLI.</summary>
    public const string ShimProduct = "Paseo Collab CLI shim";

    static IEnumerable<string> Expand(string baseDir, params string[] parts)
    {
        IEnumerable<string> current = new[] { baseDir };
        for (int i = 0; i < parts.Length; i++)
        {
            string part = parts[i];
            bool isLast = i == parts.Length - 1;
            current = current.SelectMany(dir =>
            {
                try
                {
                    if (!Directory.Exists(dir)) return Enumerable.Empty<string>();
                    return isLast ? Directory.GetFiles(dir, part) : Directory.GetDirectories(dir, part);
                }
                catch (IOException) { return Enumerable.Empty<string>(); }
                catch (UnauthorizedAccessException) { return Enumerable.Empty<string>(); }
            }).ToList();
        }
        return current;
    }

    static Version VersionFolder(string claudeExe)
    {
        Version parsed;
        string name = Directory.GetParent(claudeExe).Parent.Name;
        return Version.TryParse(name, out parsed) ? parsed : new Version(0, 0);
    }

    static bool IsShim(string exe)
    {
        try { return FileVersionInfo.GetVersionInfo(exe).ProductName == ShimProduct; }
        catch (IOException) { return false; }
    }

    // A standalone CLI install (native installer or npm) instead of an app's private copy.
    static string OnPath(string exe)
    {
        foreach (string raw in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
        {
            string dir = raw.Trim();
            if (dir.Length == 0) continue;
            try
            {
                string candidate = Path.Combine(dir, exe);
                if (File.Exists(candidate) && !IsShim(candidate)) return candidate;
            }
            catch (ArgumentException) { }
        }
        return null;
    }

    // Newer Codex apps (MSIX) bundle the CLI in the package and stop updating the bin folder.
    // The WindowsApps folder cannot be listed, so the package folder comes from the package registry.
    static IEnumerable<string> CodexPackageClis()
    {
        var found = new List<string>();
        try
        {
            using (var packages = Registry.CurrentUser.OpenSubKey(@"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages"))
            {
                if (packages == null) return found;
                foreach (string name in packages.GetSubKeyNames().Where(n => n.StartsWith("OpenAI.Codex_", StringComparison.OrdinalIgnoreCase)))
                {
                    using (var package = packages.OpenSubKey(name))
                    {
                        string folder = package == null ? null : package.GetValue("PackageRootFolder") as string;
                        if (string.IsNullOrEmpty(folder)) continue;
                        string cli = Path.Combine(folder, @"app\resources\codex.exe");
                        if (File.Exists(cli)) found.Add(cli);
                    }
                }
            }
        }
        catch (System.Security.SecurityException) { }
        catch (UnauthorizedAccessException) { }
        catch (IOException) { }
        return found;
    }

    static string Folder(Environment.SpecialFolder folder) { return Environment.GetFolderPath(folder); }

    public static string FindCodex()
    {
        return Expand(Folder(Environment.SpecialFolder.LocalApplicationData), "OpenAI", "Codex", "bin", "*", "codex.exe")
            .Concat(CodexPackageClis())
            .OrderByDescending(File.GetLastWriteTimeUtc)
            .FirstOrDefault()
            ?? OnPath("codex.exe");
    }

    public static string FindClaude()
    {
        string localAppData = Folder(Environment.SpecialFolder.LocalApplicationData);
        // The Claude app is an MSIX package, so its AppData path only exists from inside the app.
        return Expand(localAppData, "Claude-Data", "*", "claude-code", "*", "*", "claude.exe")
            .Concat(Expand(localAppData, "Packages", "Claude_*", "LocalCache", "Roaming", "Claude", "claude-code", "*", "*", "claude.exe"))
            .Concat(Expand(Folder(Environment.SpecialFolder.ApplicationData), "Claude", "claude-code", "*", "*", "claude.exe"))
            .OrderByDescending(VersionFolder)
            .FirstOrDefault()
            ?? OnPath("claude.exe")
            ?? Expand(Folder(Environment.SpecialFolder.UserProfile), ".local", "bin", "claude.exe").FirstOrDefault();
    }

    /// <summary>Looks up a CLI by its command name ("codex" or "claude"); null if unknown or not installed.</summary>
    public static string Find(string command)
    {
        if (command.Equals("codex", StringComparison.OrdinalIgnoreCase)) return FindCodex();
        if (command.Equals("claude", StringComparison.OrdinalIgnoreCase)) return FindClaude();
        return null;
    }
}
