@echo off
setlocal
chcp 65001 >nul
set PYTHONUTF8=1
where py >nul 2>nul
if errorlevel 1 (
  python "%~dp0fate.py" %*
) else (
  py -3 "%~dp0fate.py" %*
)
set fate_exit=%errorlevel%
echo.
pause
exit /b %fate_exit%
