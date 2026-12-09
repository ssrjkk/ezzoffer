# Ставит EZOffer в автозагрузку Windows. Один раз, из папки проекта:
#   powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1
# После входа в систему сайт и бот поднимаются сами. Сон и выключение компьютера их гасят.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Node.js не найден в PATH.' }
$arg = "scripts/stay.mjs"
$action = New-ScheduledTaskAction -Execute $node -Argument $arg -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName 'EZOffer' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Output "Автозагрузка включена. Снять: Unregister-ScheduledTask -TaskName EZOffer -Confirm:`$false"
