@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22.19 or newer is required.
  pause
  exit /b 1
)
node launcher.mjs start
if errorlevel 1 pause
