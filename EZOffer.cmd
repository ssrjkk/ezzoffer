@echo off
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js не найден. Установите его и откройте ярлык ещё раз.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\create-shortcut.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-autostart.ps1"
node "%~dp0scripts\stay.mjs"
if errorlevel 1 (
  pause
  exit /b 1
)
set "URL=https://localhost:9999"
if exist "%~dp0data\site.url" set /p URL=<"%~dp0data\site.url"
start "" "%URL%"
echo.
echo Сайт и бот запущены: %URL%
echo Это окно можно закрыть. После перезагрузки сервис поднимется сам.
ping -n 5 127.0.0.1 >nul
