param(
    [Parameter(Mandatory = $true)][string]$ReadyPath,
    [Parameter(Mandatory = $true)][string]$ResultPath
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type -ReferencedAssemblies System, System.Drawing, System.Windows.Forms, System.Web.Extensions -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public static class DockCompositorFixture {
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern uint GetDpiForSystem();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string cls, string title);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr window, int index);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr dest, int x, int y, int w, int h,
        IntPtr src, int srcX, int srcY, uint rasterOp);
    [DllImport("dwmapi.dll")] static extern int DwmFlush();

    sealed class Backdrop : Form {
        protected override bool ShowWithoutActivation { get { return true; } }
    }

    static bool Near(Color a, Color b, int tolerance) {
        return Math.Abs(a.R - b.R) <= tolerance && Math.Abs(a.G - b.G) <= tolerance &&
            Math.Abs(a.B - b.B) <= tolerance;
    }

    static void CheckPassThrough(IntPtr edge, Point cursor, bool expected, string phase) {
        if (!SetCursorPos(cursor.X, cursor.Y)) throw new Exception("Could not move the test cursor");
        var timer = Stopwatch.StartNew();
        bool matched = false;
        while (timer.ElapsedMilliseconds < 350) {
            if (!IsWindowVisible(edge)) throw new Exception("The real pointer " + phase + " hid the dock");
            // WS_EX_TRANSPARENT is the Win32 flag Tao uses for mouse passthrough.
            matched |= ((GetWindowLongW(edge, -20) & 0x20) != 0) == expected;
            System.Threading.Thread.Sleep(10);
        }
        var style = GetWindowLongW(edge, -20);
        if (!matched || (((style & 0x20) != 0) != expected)) {
            Point current;
            GetCursorPos(out current);
            throw new Exception("The real pointer " + phase + " did not toggle dock passthrough. " +
                "Cursor " + current + ", expected " + cursor + ", extended style 0x" + style.ToString("x"));
        }
    }

    static void VerifyPointerHandoff(IntPtr edge, Rectangle workArea) {
        var y = workArea.Top + workArea.Height / 2;
        var outside = new Point(Math.Max(workArea.Left, workArea.Right - 300), y);
        var inside = new Point(workArea.Right - 8, y);
        Point original;
        if (!GetCursorPos(out original)) throw new Exception("Could not get the original cursor position");
        try {
            CheckPassThrough(edge, outside, true, "outside the hot zone");
            CheckPassThrough(edge, inside, false, "entering the hot zone");
            CheckPassThrough(edge, outside, true, "leaving the hot zone");
            CheckPassThrough(edge, inside, false, "re-entering the hot zone");
        } finally {
            Point current;
            if (GetCursorPos(out current) && (current == inside || current == outside)) {
                SetCursorPos(original.X, original.Y);
            }
        }
    }

    public static void Run(string readyPath, string resultPath) {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        var area = Screen.PrimaryScreen.WorkingArea;
        var scale = GetDpiForSystem() / 96.0;
        var sampleWidth = (int)Math.Ceiling(64 * scale);
        var sampleY = area.Top + (int)Math.Round(area.Height / 2.0 + 17 * scale);
        var background = Color.FromArgb(29, 173, 127);
        var paper = Color.FromArgb(236, 231, 222);
        var dark = Color.FromArgb(35, 36, 41);
        var frames = new List<object>();
        using (var backdrop = new Backdrop())
        using (var stripe = new Bitmap(sampleWidth, 1))
        using (var graphics = Graphics.FromImage(stripe)) {
            backdrop.FormBorderStyle = FormBorderStyle.None;
            backdrop.ShowInTaskbar = false;
            backdrop.TopMost = true;
            backdrop.StartPosition = FormStartPosition.Manual;
            backdrop.Bounds = new Rectangle(area.Right - sampleWidth, sampleY - 16, sampleWidth, 32);
            backdrop.BackColor = background;
            backdrop.Show();
            backdrop.Update();
            DwmFlush();
            File.WriteAllText(readyPath, "ready");

            var age = Stopwatch.StartNew();
            long firstEdge = -1;
            while (age.ElapsedMilliseconds < 12000 &&
                   (firstEdge < 0 || age.ElapsedMilliseconds - firstEdge < 320)) {
                Application.DoEvents();
                System.Threading.Thread.Sleep(4);
                DwmFlush();
                var splash = FindWindow(null, "QueryBeacon Intro");
                var edge = FindWindow(null, "QueryBeacon Edge");
                bool splashVisible = IsWindowVisible(splash);
                bool edgeVisible = IsWindowVisible(edge);
                if (!splashVisible && !edgeVisible && frames.Count == 0) continue;
                if (edgeVisible && firstEdge < 0) firstEdge = age.ElapsedMilliseconds;
                var src = GetDC(IntPtr.Zero);
                var dest = graphics.GetHdc();
                try {
                    if (!BitBlt(dest, 0, 0, sampleWidth, 1, src, area.Right - sampleWidth,
                               sampleY, 0x40CC0020)) throw new Exception("Desktop stripe capture failed");
                } finally {
                    graphics.ReleaseHdc(dest);
                    ReleaseDC(IntPtr.Zero, src);
                }
                int width = 0;
                for (int x = sampleWidth - 1; x >= 0; x--) {
                    var pixel = stripe.GetPixel(x, 0);
                    if (!Near(pixel, paper, 27) && !Near(pixel, dark, 24)) break;
                    width++;
                }
                var core = stripe.GetPixel(sampleWidth - (int)Math.Round(9 * scale), 0);
                var shadow = stripe.GetPixel(sampleWidth - (int)Math.Round(28 * scale), 0);
                var rim = stripe.GetPixel(sampleWidth - 1, 0);
                frames.Add(new { ms = age.ElapsedMilliseconds, splashVisible, edgeVisible, width,
                    core = new[] { core.R, core.G, core.B }, shadow = new[] { shadow.R, shadow.G, shadow.B },
                    rim = new[] { rim.R, rim.G, rim.B } });
            }
        }
        string pointerError = null;
        try {
            VerifyPointerHandoff(FindWindow(null, "QueryBeacon Edge"), area);
        } catch (Exception ex) {
            pointerError = ex.Message;
        }
        var json = new JavaScriptSerializer().Serialize(new { scale, frames, pointerError });
        File.WriteAllText(resultPath + ".tmp", json);
        File.Move(resultPath + ".tmp", resultPath);
    }
}
'@

[DockCompositorFixture]::Run($ReadyPath, $ResultPath)
