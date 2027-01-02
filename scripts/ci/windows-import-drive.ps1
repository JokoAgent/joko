param(
  [Parameter(Mandatory)][ValidateSet("connect", "interrupt", "restore", "cleanup")][string]$Action,
  [Parameter(Mandatory)][guid]$Id,
  [Parameter(Mandatory)][string]$Directory,
  [ValidatePattern('^[D-Z]:$')][string]$Drive
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
  throw 'This fixture requires a disposable Windows Actions runner.'
}
$root = (Get-Item -LiteralPath $Directory).FullName
$temp = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\') + '\'
if (-not $root.StartsWith($temp, [StringComparison]::OrdinalIgnoreCase) -or
    (Split-Path -Leaf $root) -ne $Id.ToString()) {
  throw 'Expected the new per-test directory below the runner temp directory.'
}
$name = 'JokoImport' + $Id.ToString('N') + '$'
$remote = '\\localhost\' + $name
$mapping = @(Get-SmbMapping | Where-Object { $_.RemotePath -eq $remote })
$share = Get-SmbShare -Name $name -ErrorAction SilentlyContinue
if (($share -and $share.Path -ne $root) -or $mapping.Count -gt 1 -or
    ($Drive -and $mapping.Count -and $mapping[0].LocalPath -ne $Drive)) {
  throw 'The share or drive no longer belongs to this test.'
}

if ($Action -eq 'interrupt') {
  if (-not $share -or $mapping.Count -ne 1) { throw 'No live mapping to interrupt.' }
  Remove-SmbShare -Name $name -Force
  # Leave the client mapping in place while the service probes the path.
  if ((Get-SmbMapping -LocalPath $Drive).RemotePath -ne $remote) { throw 'Lost the client mapping.' }
  return
}
if ($Action -eq 'cleanup' -or $Action -eq 'restore') {
  if ($mapping.Count) { Remove-SmbMapping -LocalPath $mapping[0].LocalPath -Force }
  if ($Action -eq 'cleanup') {
    if ($share) { Remove-SmbShare -Name $name -Force }
    return
  }
}
if ($Action -eq 'connect') {
  $letters = [IO.Directory]::GetLogicalDrives() + @(Get-SmbMapping | ForEach-Object { $_.LocalPath + '\' })
  $Drive = 90..68 | ForEach-Object { [string][char]$_ + ':' } |
    Where-Object { $letters -notcontains ($_ + '\') } | Select-Object -First 1
}
if (-not $Drive -or $share) { throw 'Expected an unused drive and share.' }
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
New-SmbShare -Name $name -Path $root -Temporary -ReadAccess $account -CachingMode None | Out-Null
New-SmbMapping -RemotePath $remote -LocalPath $Drive -Persistent $false | Out-Null
Write-Output $Drive
