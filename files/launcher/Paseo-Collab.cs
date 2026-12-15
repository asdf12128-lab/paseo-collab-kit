// Opens the official Paseo desktop app with this install's own data folder, and with the current
// Claude CLI (and the Codex CLI, when installed) on PATH. Their folders change on every app update.
// Build with CliLocator.cs; the shims folder holds codex.exe / claude.exe built from CliShim.cs.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Windows.Forms;

static class PaseoCollab
{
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
        // The shims come first: Paseo keeps this PATH for as long as it runs, while the Codex and
        // Claude apps update themselves and delete the old CLI folder. The shims look up the current
        // CLI on every start; the folders found now stay behind them as a fallback.
        var path = new List<string> { root, Path.Combine(root, @"desktop\resources\bin"), Path.Combine(root, "shims") };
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
        string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        if (!File.Exists(app)) return Fail("Paseo.exe를 찾지 못했습니다: " + app + "\n\n설치(Install.cmd)를 다시 실행해 주세요.");
        string codex = CliLocator.FindCodex();
        string claude = CliLocator.FindClaude();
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
