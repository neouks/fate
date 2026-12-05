@echo off
setlocal
chcp 65001 >nul
set PYTHONUTF8=1
py -3 -c "import sys; sys.exit(sys.version_info < (3, 8))" >nul 2>nul
if not errorlevel 1 goto py_launcher
python -c "import sys; sys.exit(sys.version_info < (3, 8))" >nul 2>nul
if errorlevel 1 goto missing_python
python "%~dp0launch.py" %*
set fate_exit=%errorlevel%
goto done

:py_launcher
py -3 "%~dp0launch.py" %*
set fate_exit=%errorlevel%
goto done

:missing_python
echo Install Python 3.8 or newer from https://www.python.org/downloads/windows/ and add it to PATH.
pause
exit /b 1

:done
echo.
pause
exit /b %fate_exit%
