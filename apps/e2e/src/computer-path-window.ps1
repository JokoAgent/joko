param([string]$VerifyImage, [switch]$Zoom, [ValidateSet('none','plain','password','mask','virtual','virtual-password','virtual-readonly')][string]$Editor = 'none')
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:JOKO_CI_RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:JOKO_CI_WINDOW_DRIVER) {
    throw 'This window is available only in the hosted Windows Computer test.'
}
Add-Type -AssemblyName System.Drawing
$left = [System.Drawing.Color]::FromArgb(26, 152, 108)
$right = [System.Drawing.Color]::FromArgb(168, 82, 212)
if ($VerifyImage) {
    $image = [System.Drawing.Bitmap]::new($VerifyImage)
    try {
        if ($Zoom) {
            $pixel = $image.GetPixel([int]($image.Width / 2), [int]($image.Height / 2))
            if ($image.RawFormat.Guid -ne [System.Drawing.Imaging.ImageFormat]::Jpeg.Guid -or
                [Math]::Abs($pixel.R - $right.R) -gt 8 -or [Math]::Abs($pixel.G - $right.G) -gt 8 -or [Math]::Abs($pixel.B - $right.B) -gt 8) {
                throw 'Expected a JPEG from the right half of the original window.'
            }
            [Console]::WriteLine(('{0} {1}' -f $image.Width, $image.Height))
            exit 0
        }
        if ($image.RawFormat.Guid -ne [System.Drawing.Imaging.ImageFormat]::Png.Guid -or $image.Width -lt 320 -or $image.Height -lt 180) {
            throw 'The target window PNG has no valid dimensions.'
        }
        foreach ($sample in @(@(0.25, $left), @(0.75, $right))) {
            $pixel = $image.GetPixel([int]($image.Width * $sample[0]), [int]($image.Height / 2))
            if ([Math]::Abs($pixel.R - $sample[1].R) -gt 3 -or [Math]::Abs($pixel.G - $sample[1].G) -gt 3 -or [Math]::Abs($pixel.B - $sample[1].B) -gt 3) {
                throw 'The approved image does not show the original two-color test window.'
            }
        }
        [Console]::WriteLine('verified')
    } finally { $image.Dispose() }
    exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class JokoFixtureWindow {
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] public static extern IntPtr GetFocus();
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
}
'@
if ($Editor -in @('virtual','virtual-password','virtual-readonly')) {
    Add-Type -AssemblyName PresentationCore,PresentationFramework,WindowsBase
    $frame = [System.Windows.Window]::new()
    $frame.Title = 'Joko Computer virtual focus'
    $frame.Width = 380
    $frame.Height = 160
    $frame.Topmost = $true
    if ($Editor -in @('virtual','virtual-readonly')) {
        $inputField = [System.Windows.Controls.TextBox]::new()
        $inputField.IsReadOnly = $Editor -eq 'virtual-readonly'
        $inputField.Add_TextChanged({ [Environment]::Exit(2) })
    } else {
        $inputField = [System.Windows.Controls.PasswordBox]::new()
        $inputField.Add_PasswordChanged({ [Environment]::Exit(2) })
    }
    $frame.Content = $inputField
    $frame.Add_Loaded({
        [void][JokoFixtureWindow]::ShowWindow([System.Windows.Interop.WindowInteropHelper]::new($frame).Handle, 5)
    })
    $frame.Add_ContentRendered({
        $handle = [System.Windows.Interop.WindowInteropHelper]::new($frame).Handle
        [void]$frame.Activate()
        [void]$inputField.Focus()
        if (!$inputField.IsKeyboardFocused -or
            [JokoFixtureWindow]::GetFocus() -ne $handle -or [JokoFixtureWindow]::GetForegroundWindow() -ne $handle) {
            [Console]::Error.WriteLine('Could not establish virtual focus in the foreground test window.')
            [Environment]::Exit(3)
        }
        $retired = [System.Windows.Forms.Form]::new()
        try { $previous = $retired.Handle } finally { $retired.Dispose() }
        if ([JokoFixtureWindow]::IsWindow($previous)) { throw 'The retired handle is still valid.' }
        [Console]::WriteLine(('{0} {1} {2}' -f $handle.ToInt64(), $previous.ToInt64(), $PID))
        [Console]::Out.Flush()
    })
    [void]$frame.ShowDialog()
    exit 0
}
$form = [System.Windows.Forms.Form]::new()
$form.Text = 'Joko Computer path test'
$form.ClientSize = [System.Drawing.Size]::new(480, 240)
$form.BackColor = $left
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true
$form.ShowInTaskbar = $true
$form.WindowState = [System.Windows.Forms.FormWindowState]::Normal
$panel = [System.Windows.Forms.Panel]::new()
$panel.BackColor = $right
$panel.Dock = 'Right'
$panel.Width = 240
$form.Controls.Add($panel)
if ($Editor -eq 'none') {
    # Measure delivery in the original window, independently of the driver's receipt.
    $reportClick = {
        param($sender, $eventArgs)
        $screen = $sender.PointToScreen($eventArgs.Location)
        [Console]::WriteLine(('{0} {1} {2}' -f $eventArgs.Button, ($screen.X - $form.Left), ($screen.Y - $form.Top)))
        [Console]::Out.Flush()
    }
    $form.Add_MouseDown($reportClick)
    $panel.Add_MouseDown($reportClick)
}
if ($Editor -ne 'none') {
    $field = [System.Windows.Forms.TextBox]::new()
    $field.Location = [System.Drawing.Point]::new(12, 12)
    $field.Width = 180
    if ($Editor -eq 'password') { $field.UseSystemPasswordChar = $true }
    if ($Editor -eq 'mask') { $field.PasswordChar = '*' }
    $form.Controls.Add($field)
    $form.ActiveControl = $field
}
$form.Add_Shown({
    # The hidden console's startup flags can suppress the first ShowWindow.
    # Explicitly show only the fixture on the isolated hosted runner.
    [void][JokoFixtureWindow]::ShowWindow($form.Handle, 5)
    $form.Activate()
    $form.BringToFront()
    $form.Refresh()
    [uint32]$owner = 0
    [void][JokoFixtureWindow]::GetWindowThreadProcessId($form.Handle, [ref]$owner)
    if ($owner -ne $PID -or ![JokoFixtureWindow]::IsWindowVisible($form.Handle)) {
        throw 'The original test window is not visible in its owning process.'
    }
    # Retire a second handle owned by this process without targeting any other application.
    $retired = [System.Windows.Forms.Form]::new()
    try {
        $retired.Text = 'Retired Joko fixture'
        $previous = $retired.Handle
        [void][JokoFixtureWindow]::GetWindowThreadProcessId($previous, [ref]$owner)
        if ($owner -ne $PID -or $previous -eq $form.Handle) { throw 'Expected a separate owned handle.' }
    } finally { $retired.Dispose() }
    if ([JokoFixtureWindow]::IsWindow($previous)) { throw 'The retired handle is still valid.' }
    if ($Editor -ne 'none') {
        $field.Add_TextChanged({ if ($field.TextLength -gt 0) { [Environment]::Exit(2) } })
        # Shown may still be followed by activation messages. Check both WinForms
        # and the thread's native focus on the next turn of its own message loop.
        $script:retiredEditorWindow = $previous
        [void]$form.BeginInvoke([Action]{
            $form.Activate()
            if (!$field.Focus() -or !$field.Focused -or [JokoFixtureWindow]::GetFocus() -ne $field.Handle) {
                [Console]::Error.WriteLine('Cannot focus the owned editor.')
                [Environment]::Exit(3)
            }
            [Console]::WriteLine(('{0} {1} {2}' -f $form.Handle.ToInt64(), $script:retiredEditorWindow.ToInt64(), $PID))
            [Console]::Out.Flush()
        })
        return
    }
    [Console]::WriteLine(('{0} {1}' -f $form.Handle.ToInt64(), $previous.ToInt64()))
    [Console]::Out.Flush()
})
try { [System.Windows.Forms.Application]::Run($form) }
finally { $form.Dispose() }
