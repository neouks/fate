@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Install Node.js 22 or newer, then run this script again.
  pause
  exit /b 1
)
node serve.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
