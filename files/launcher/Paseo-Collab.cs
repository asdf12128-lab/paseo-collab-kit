// Opens the official Paseo desktop app with this install's own data folder, and with the current
// Claude CLI (and the Codex CLI, when installed) on PATH. Their folders change on every app update.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Windows.Forms;

static class PaseoCollab
{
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
                if (File.Exists(candidate)) return candidate;
            }
            catch (ArgumentException) { }
        }
        return null;
    }

    static string FindCodex(string localAppData)
    {
        return Expand(localAppData, "OpenAI", "Codex", "bin", "*", "codex.exe")
            .OrderByDescending(File.GetLastWriteTimeUtc)
            .FirstOrDefault()
            ?? OnPath("codex.exe");
    }

    static string FindClaude(string localAppData, string roamingAppData, string userProfile)
    {
        // The Claude app is an MSIX package, so its AppData path only exists from inside the app.
        return Expand(localAppData, "Claude-Data", "*", "claude-code", "*", "*", "claude.exe")
            .Concat(Expand(localAppData, "Packages", "Claude_*", "LocalCache", "Roaming", "Claude", "claude-code", "*", "*", "claude.exe"))
            .Concat(Expand(roamingAppData, "Claude", "claude-code", "*", "*", "claude.exe"))
            .OrderByDescending(VersionFolder)
            .FirstOrDefault()
            ?? OnPath("claude.exe")
            ?? Expand(userProfile, ".local", "bin", "claude.exe").FirstOrDefault();
    }

    static int Fail(string message)
    {
        MessageBox.Show(message, "Paseo Collab", MessageBoxButtons.OK, MessageBoxIcon.Error);
        return 1;
    }

    static void PrepareEnvironment(ProcessStartInfo start, string root, string userProfile, string codex, string claude)
    {
        var env = start.EnvironmentVariables;
        foreach (string name in env.Keys.Cast<string>().ToList())
        {
            if (name.Equals("CLAUDECODE", StringComparison.OrdinalIgnoreCase)
                || name.StartsWith("CLAUDE_CODE_", StringComparison.OrdinalIgnoreCase)
                || name.Equals("ELECTRON_RUN_AS_NODE", StringComparison.OrdinalIgnoreCase))
            {
                env.Remove(name);
            }
        }
        env["PASEO_ELECTRON_USER_DATA_DIR"] = Path.Combine(root, "desktop-data");
        env["PASEO_HOME"] = Path.Combine(root, "home");
        env["CODEX_HOME"] = Path.Combine(userProfile, ".codex");
        var path = new List<string> { root, Path.Combine(root, @"desktop\resources\bin") };
        // Codex is optional: without it the collab room runs Claude alone.
        if (codex != null) path.Add(Path.GetDirectoryName(codex));
        path.Add(Path.GetDirectoryName(claude));
        path.Add(env["PATH"]);
        env["PATH"] = string.Join(";", path);
    }

    // Runs auto-approve-messages.mjs on the Node runtime built into Paseo.exe. It exits by itself
    // if another copy is running, or once the Paseo daemon has been gone for two minutes.
    static void StartMessageApprover(string app, string root, string userProfile, string codex, string claude)
    {
        string runner = Path.Combine(root, @"desktop\resources\app.asar.unpacked\dist\daemon\node-entrypoint-runner.js");
        string script = Path.Combine(root, @"launcher\auto-approve-messages.mjs");
        var start = new ProcessStartInfo(app, "--disable-warning=DEP0040 \"" + runner + "\" node-script \"" + script + "\"");
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.WorkingDirectory = Path.GetDirectoryName(app);
        PrepareEnvironment(start, root, userProfile, codex, claude);
        start.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
        start.EnvironmentVariables["PASEO_NODE_ENV"] = "production";
        Process.Start(start);
    }

    [STAThread]
    static int Main(string[] args)
    {
        string root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        string app = Path.Combine(root, @"desktop\Paseo.exe");
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string roamingAppData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        if (!File.Exists(app)) return Fail("Paseo.exe를 찾지 못했습니다: " + app + "\n\n설치(Install.cmd)를 다시 실행해 주세요.");
        string codex = FindCodex(localAppData);
        string claude = FindClaude(localAppData, roamingAppData, userProfile);
        if (claude == null)
        {
            return Fail("Claude Code(claude.exe)를 찾지 못했습니다.\n\n"
                + "Claude 데스크톱 앱에서 Code 탭을 한 번 열거나 Claude Code CLI를 설치한 뒤 다시 실행해 주세요.");
        }

        StartMessageApprover(app, root, userProfile, codex, claude);
        if (args.Contains("--approver-only")) return 0;

        // No command-line arguments here: Paseo.exe treats them as CLI commands and exits.
        var start = new ProcessStartInfo(app);
        start.UseShellExecute = false;
        start.WorkingDirectory = Path.GetDirectoryName(app);
        PrepareEnvironment(start, root, userProfile, codex, claude);
        Process.Start(start);
        return 0;
    }
}
