# Используем известную папку Windows: она учитывает перенаправление в OneDrive.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root 'EZOffer.cmd'
$desktop = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)
if (-not (Test-Path -LiteralPath $target -PathType Leaf)) { throw "Не найден $target." }
if (-not $desktop -or -not (Test-Path -LiteralPath $desktop -PathType Container)) {
  throw 'Windows не вернула доступную папку рабочего стола.'
}

$shell = New-Object -ComObject WScript.Shell
$shortcutPath = Join-Path $desktop 'EZOffer.lnk'
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = $root
$shortcut.WindowStyle = 1
$shortcut.Description = 'Открыть локальный кабинет EZOffer'
$shortcut.Save()
Write-Output "Ярлык: $shortcutPath"
