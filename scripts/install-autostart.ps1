# Ставит EZOffer в автозагрузку текущего пользователя. Права администратора не нужны.
#   powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Node.js не найден в PATH.' }
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $node -Argument 'scripts/stay.mjs' -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'EZOffer' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
$desk = [Environment]::GetFolderPath('Desktop')
$lnkPath = Join-Path $desk 'EZOffer.lnk'
$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($lnkPath)
$lnk.TargetPath = Join-Path $root 'EZOffer.cmd'
$lnk.WorkingDirectory = $root
$lnk.WindowStyle = 7
$lnk.Description = 'Запустить сайт и бота EZOffer'
$lnk.Save()
Write-Output "Ярлык на рабочем столе: $lnkPath"

