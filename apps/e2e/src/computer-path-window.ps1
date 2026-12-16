param([string]$VerifyImage)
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
$form.Add_Shown({
    $form.Activate()
    $form.BringToFront()
    $form.Refresh()
    [Console]::WriteLine($form.Handle.ToInt64())
    [Console]::Out.Flush()
})
try { [System.Windows.Forms.Application]::Run($form) }
finally { $form.Dispose() }
