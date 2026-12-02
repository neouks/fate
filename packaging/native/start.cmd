@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
set PYTHONUTF8=1
where py >nul 2>nul
if errorlevel 1 (
  python start.py
) else (
  py -3 start.py
)
set fate_exit=%errorlevel%
pause
exit /b %fate_exit%
