param(
    [Parameter(Mandatory = $true)][string]$ReadyPath,
    [switch]$DoubleAlt,
    [switch]$NoSelection
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class CaptureFixtureInput {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr target);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr target, IntPtr process);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint first, uint second, bool attach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);

    [StructLayout(LayoutKind.Sequential)] struct Input {
        public uint Type;
        public InputData Data;
    }
    [StructLayout(LayoutKind.Explicit)] struct InputData {
        [FieldOffset(0)] public MouseInput Mouse;
        [FieldOffset(0)] public KeyboardInput Key;
    }
    [StructLayout(LayoutKind.Sequential)] struct MouseInput {
        public int X, Y;
        public uint Data, Flags, Time;
        public IntPtr Extra;
    }
    [StructLayout(LayoutKind.Sequential)] struct KeyboardInput {
        public ushort Key, Scan;
        public uint Flags, Time;
        public IntPtr Extra;
    }

    public static void Activate(IntPtr window) {
        uint current = GetCurrentThreadId();
        uint foreground = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero);
        bool attached = foreground != 0 && foreground != current && AttachThreadInput(current, foreground, true);
        try { SetForegroundWindow(window); }
        finally { if (attached) AttachThreadInput(current, foreground, false); }
    }

    public static bool TapRightAlt() {
        var down = new Input { Type = 1, Data = new InputData { Key = new KeyboardInput { Key = 0xA5, Flags = 1 } } };
        var up = down;
        up.Data.Key.Flags = 3;
        return SendInput(2, new[] { down, up }, Marshal.SizeOf(typeof(Input))) == 2;
    }
}
'@

$window = New-Object System.Windows.Window
$window.Title = 'QueryBeacon native selection fixture'
$window.Width = 440
$window.Height = 160
$window.WindowStartupLocation = 'CenterScreen'
$editor = New-Object System.Windows.Controls.TextBox
$editor.FontSize = 18
$editor.Text = 'QueryBeacon native selection 49037'
$editor.Add_PreviewKeyDown({
    param($sender, $eventArgs)
    # A failed UIA read should never copy this fixture over the user's clipboard.
    if ($eventArgs.Key -eq 'C' -and [System.Windows.Input.Keyboard]::Modifiers -eq 'Control') {
        $eventArgs.Handled = $true
    }
})
$window.Content = $editor

$tapTimer = New-Object System.Windows.Threading.DispatcherTimer
$tapTimer.Interval = [TimeSpan]::FromMilliseconds(125)
$script:tapCount = 0
$tapTimer.Add_Tick({
    if (-not [CaptureFixtureInput]::TapRightAlt()) { throw 'Failed to send the fixture hotkey' }
    $script:tapCount += 1
    if ($script:tapCount -eq 2) { $tapTimer.Stop() }
})
$expiryTimer = New-Object System.Windows.Threading.DispatcherTimer
$expiryTimer.Interval = [TimeSpan]::FromSeconds(20)
$expiryTimer.Add_Tick({ $window.Close() })

$window.Add_ContentRendered({
    $handle = (New-Object System.Windows.Interop.WindowInteropHelper($window)).Handle
    [CaptureFixtureInput]::Activate($handle)
    [void]$editor.Focus()
    if (-not $NoSelection) { $editor.SelectAll() }
    if ([CaptureFixtureInput]::GetForegroundWindow() -ne $handle -or -not $editor.IsKeyboardFocused) {
        throw 'Native selection fixture did not receive foreground focus'
    }
    [IO.File]::WriteAllText($ReadyPath, 'ready')
    if ($DoubleAlt) { $tapTimer.Start() }
    $expiryTimer.Start()
})
[void]$window.ShowDialog()
$tapTimer.Stop()
$expiryTimer.Stop()
