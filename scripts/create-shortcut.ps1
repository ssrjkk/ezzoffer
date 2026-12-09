# Кладёт ярлык EZOffer на рабочий стол. Один раз из папки проекта:
#   powershell -ExecutionPolicy Bypass -File scripts\create-shortcut.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root 'EZOffer.cmd'
if (-not (Test-Path $target)) { throw "Не найден $target" }
$desktop = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktop 'EZOffer.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = $root
$shortcut.WindowStyle = 1
$shortcut.Description = 'Запустить сайт и бота EZOffer'
$shortcut.Save()
Write-Output "Ярлык: $shortcutPath"
