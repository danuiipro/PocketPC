// SPDX-License-Identifier: AGPL-3.0-only
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Windows.Forms;

[assembly: AssemblyTitle("PocketPC Setup")]
[assembly: AssemblyProduct("PocketPC")]
[assembly: AssemblyCompany("danuiipro")]
[assembly: AssemblyVersion("0.1.0.0")]
[assembly: AssemblyFileVersion("0.1.0.0")]

internal static class Setup
{
    [STAThread]
    private static int Main(string[] args)
    {
        bool interactive = args.Length == 0;
        string destination = null;
        string startMenu = null;
        try
        {
            if (interactive)
            {
                Application.EnableVisualStyles();
                destination = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PocketPC");
                startMenu = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                if (MessageBox.Show("Install PocketPC 0.1.0 Alpha for the current Windows user?\n\n" + destination + "\n\nStart menu shortcuts are added for this user. Existing PocketPC data is preserved. This installer is an unsigned experimental preview. Do not use sensitive files.\n\nOriginally developed by danuiipro.", "PocketPC Setup", MessageBoxButtons.OKCancel, MessageBoxIcon.Information) != DialogResult.OK) return 0;
            }
            else if (args.Length == 2 && args[0] == "--destination") destination = args[1];
            else if (args.Length == 4 && args[0] == "--destination" && args[2] == "--start-menu") { destination = args[1]; startMenu = args[3]; }
            else return 2;
            if (String.IsNullOrWhiteSpace(destination) || !Path.IsPathRooted(destination)) throw new InvalidOperationException("Installation requires an absolute destination.");
            destination = Path.GetFullPath(destination);
            if (!String.IsNullOrEmpty(startMenu))
            {
                if (!Path.IsPathRooted(startMenu)) throw new InvalidOperationException("The Start menu folder must be an absolute path.");
                startMenu = Path.GetFullPath(startMenu);
            }
            Install(destination, startMenu);
        }
        catch (Exception error)
        {
            if (interactive) MessageBox.Show("Installation failed. " + error.Message, "PocketPC Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
            else Console.Error.WriteLine(error.Message);
            return 1;
        }
        if (interactive) ShowSuccess(destination, !String.IsNullOrEmpty(startMenu) && File.Exists(Path.Combine(startMenu, "PocketPC", "PocketPC.lnk")));
        return 0;
    }

    // Runs only after a successful install: nothing here may turn that into a reported failure.
    private static void ShowSuccess(string destination, bool startMenu)
    {
        try
        {
            using (var form = CreateSuccessForm(destination, path => OpenFolder(path, Process.Start), startMenu)) form.ShowDialog();
        }
        catch (Exception)
        {
            try { MessageBox.Show("PocketPC is installed in:\n\n" + destination + "\n\nOpen Setup PocketPC.cmd there.", "PocketPC Setup", MessageBoxButtons.OK, MessageBoxIcon.Information); }
            catch (Exception) { }
        }
    }

    private static Form CreateSuccessForm(string destination, Action<string> openFolder, bool startMenu)
    {
        var form = new Form { Text = "PocketPC Setup", Font = SystemFonts.MessageBoxFont, AutoScaleMode = AutoScaleMode.Font, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false, StartPosition = FormStartPosition.CenterScreen };
        var layout = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Padding = new Padding(12) };
        var heading = new Label { Text = "PocketPC is installed in:", AutoSize = true };
        // Read-only text box so the whole path is visible and can be copied.
        var location = new TextBox { Name = "InstallPath", Text = destination, ReadOnly = true, Multiline = true, Size = new Size(440, 48) };
        var next = new Label { Name = "Next", Text = (startMenu ? "Next: in the Start menu, PocketPC folder, open Set up PocketPC, then PocketPC." : "Next: open Setup PocketPC.cmd in that folder, then use PocketPC.cmd to open the workspace.") + " No workspace was started.", AutoSize = true, MaximumSize = new Size(440, 0) };
        var status = new Label { Name = "Status", AutoSize = true, MaximumSize = new Size(440, 0), Visible = false };
        var buttons = new FlowLayoutPanel { AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink };
        var open = new Button { Name = "OpenFolder", Text = "Open install folder", AutoSize = true };
        var close = new Button { Name = "Close", Text = "Close", AutoSize = true, DialogResult = DialogResult.Cancel };
        open.Click += (sender, e) =>
        {
            try
            {
                openFolder(destination);
                status.Visible = false;
            }
            catch (Exception error)
            {
                status.Text = "Could not open the folder. PocketPC is still installed; open the path above yourself. " + error.Message;
                status.Visible = true;
            }
        };
        buttons.Controls.AddRange(new Control[] { open, close });
        layout.Controls.AddRange(new Control[] { heading, location, next, status, buttons });
        form.Controls.Add(layout);
        form.AcceptButton = close;
        form.CancelButton = close;
        form.ActiveControl = close;
        return form;
    }

    private static void OpenFolder(string path, Func<ProcessStartInfo, Process> start)
    {
        if (!Directory.Exists(path)) throw new DirectoryNotFoundException("The folder was not found.");
        // The trailing separator stops the shell from running a same-named program beside the folder.
        var info = new ProcessStartInfo(path.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar);
        info.UseShellExecute = true;
        using (start(info)) { }
    }

    private static void Install(string destination, string startMenu)
    {
        // Extract the embedded, build-verified portable ZIP into a unique staging directory.
        string staging = Path.Combine(Path.GetTempPath(), "pp-" + Path.GetRandomFileName());
        Directory.CreateDirectory(staging);
        try
        {
            Assembly assembly = Assembly.GetExecutingAssembly();
            string expected;
            using (var reader = new StreamReader(assembly.GetManifestResourceStream("PocketPC.Payload.SHA256"))) expected = reader.ReadToEnd().Trim();
            using (var payload = assembly.GetManifestResourceStream("PocketPC.Payload.zip"))
            {
                if (payload == null || !payload.CanSeek) throw new InvalidDataException("Missing embedded package.");
                using (var sha = SHA256.Create())
                {
                    string actual = BitConverter.ToString(sha.ComputeHash(payload)).Replace("-", "");
                    if (!String.Equals(actual, expected, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Embedded package checksum mismatch.");
                }
                payload.Position = 0;
                using (var archive = new ZipArchive(payload, ZipArchiveMode.Read))
                {
                    string prefix = staging + Path.DirectorySeparatorChar;
                    string archiveRoot = null;
                    foreach (var entry in archive.Entries)
                    {
                        string name = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        if (Path.IsPathRooted(name) || name.IndexOf(':') >= 0) throw new InvalidDataException("Invalid archive path.");
                        int slash = name.IndexOf(Path.DirectorySeparatorChar);
                        if (slash < 1) throw new InvalidDataException("Invalid archive root.");
                        string candidateRoot = name.Substring(0, slash);
                        if (candidateRoot == "." || candidateRoot == "..") throw new InvalidDataException("Invalid archive root.");
                        if (archiveRoot == null) archiveRoot = candidateRoot;
                        if (!String.Equals(archiveRoot, candidateRoot, StringComparison.Ordinal)) throw new InvalidDataException("Multiple archive roots.");
                        name = name.Substring(slash + 1);
                        if (name.Length == 0) continue;
                        string target = Path.GetFullPath(Path.Combine(staging, name));
                        if (!target.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Archive path escapes staging.");
                        if (name.EndsWith("\\", StringComparison.Ordinal)) { Directory.CreateDirectory(target); continue; }
                        Directory.CreateDirectory(Path.GetDirectoryName(target));
                        using (var input = entry.Open()) using (var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None)) input.CopyTo(output);
                    }
                }
            }
            string root = staging;
            string node = Path.Combine(root, "runtime", "node.exe");
            string script = Path.Combine(root, "scripts", "distribution.mjs");
            if (!File.Exists(node) || !File.Exists(script)) throw new InvalidDataException("Incomplete portable package.");
            var info = new ProcessStartInfo(node, Quote(script) + " install --destination " + Quote(destination) + (String.IsNullOrEmpty(startMenu) ? "" : " --start-menu " + Quote(startMenu)));
            info.WorkingDirectory = root;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            using (var child = Process.Start(info))
            {
                var output = child.StandardOutput.ReadToEndAsync();
                var errors = child.StandardError.ReadToEndAsync();
                child.WaitForExit();
                if (child.ExitCode != 0) throw new InvalidOperationException(errors.Result.Trim());
                Console.WriteLine(output.Result);
            }
        }
        finally { Directory.Delete(staging, true); }
    }

    // Windows argument escaping (including a trailing backslash inside quotes).
    private static string Quote(string value)
    {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') result.Append('\\', slashes * 2 + 1);
            else result.Append('\\', slashes);
            slashes = 0;
            result.Append(c);
        }
        result.Append('\\', slashes * 2).Append('"');
        return result.ToString();
    }
}
