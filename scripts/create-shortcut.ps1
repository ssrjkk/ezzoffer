# Кладёт ярлык EZOffer на рабочий стол. Печатает каждый проверенный путь.
#   powershell -ExecutionPolicy Bypass -File scripts\create-shortcut.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root 'EZOffer.cmd'
if (-not (Test-Path $target)) { throw "Не найден $target. Сначала git pull." }

$candidates = New-Object System.Collections.Generic.List[string]
function Add-Candidate([string]$path) {
  if (-not $path) { return }
  $expanded = [Environment]::ExpandEnvironmentVariables($path)
  if (-not $candidates.Contains($expanded)) { $candidates.Add($expanded) }
}

try {
  Add-Candidate (New-Object -ComObject Shell.Application).NameSpace('shell:Desktop').Self.Path
} catch { }
Add-Candidate ([Environment]::GetFolderPath('Desktop'))
try {
  $reg = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders' -Name Desktop -ErrorAction Stop
  Add-Candidate $reg.Desktop
} catch { }
Add-Candidate (Join-Path $env:USERPROFILE 'Desktop')
Add-Candidate (Join-Path $env:USERPROFILE 'OneDrive\Desktop')
Add-Candidate (Join-Path $env:USERPROFILE 'OneDrive\Рабочий стол')
if ($env:OneDrive) {
  Add-Candidate (Join-Path $env:OneDrive 'Desktop')
  Add-Candidate (Join-Path $env:OneDrive 'Рабочий стол')
}

Write-Output 'Проверенные пути:'
$written = 0
$shell = New-Object -ComObject WScript.Shell
foreach ($dir in $candidates) {
  $exists = Test-Path -LiteralPath $dir
  Write-Output ("  {0}  {1}" -f ($(if ($exists) { 'есть' } else { 'нет ' })), $dir)
  if (-not $exists) { continue }
  $shortcutPath = Join-Path $dir 'EZOffer.lnk'
  $shortcut = $shell.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = $target
  $shortcut.WorkingDirectory = $root
  $shortcut.WindowStyle = 1
  $shortcut.Description = 'Запустить сайт и бота EZOffer'
  $shortcut.Save()
  Write-Output "Ярлык лежит здесь: $shortcutPath"
  $written++
}
if ($written -eq 0) { throw 'Ни одна папка рабочего стола не найдена.' }
