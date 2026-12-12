@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js не найден. Установите Node.js 24 LTS и снова запустите EZOffer.
  pause
  exit /b 1
)
node "%~dp0scripts\desktop.mjs" --open
if errorlevel 1 (
  pause
  exit /b 1
)
