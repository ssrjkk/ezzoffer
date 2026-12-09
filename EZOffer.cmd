@echo off
chcp 65001 >nul
cd /d "%~dp0"
title EZOffer

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js не найден. Установите его с https://nodejs.org и откройте ярлык снова.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-autostart.ps1"
node "%~dp0scripts\stay.mjs"
if errorlevel 1 (
  echo Сервис не запустился.
  pause
  exit /b 1
)

start "" "https://localhost:9999"
echo.
echo Сайт открыт: https://localhost:9999
echo Это окно можно закрыть. Следующий запуск — ярлык EZOffer на рабочем столе.
timeout /t 5 >nul
