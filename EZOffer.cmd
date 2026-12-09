@echo off
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js не найден. Установите его и откройте ярлык ещё раз.
  pause
  exit /b 1
)
node scripts\stay.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
start "" "https://localhost:9999"
echo.
echo Сайт и бот запущены: https://localhost:9999
echo Это окно можно закрыть.
ping -n 5 127.0.0.1 >nul
