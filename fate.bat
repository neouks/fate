@echo off
setlocal
chcp 65001 >nul
set PYTHONUTF8=1
set "fate_entry=%~dp0fate.py"
set "FATE_LAUNCH_CWD=%CD%"
pushd "%TEMP%" || exit /b 1
py -3 -c "import sys; sys.exit(sys.version_info < (3, 8))" >nul 2>nul
if not errorlevel 1 goto py_launcher
python -c "import sys; sys.exit(sys.version_info < (3, 8))" >nul 2>nul
if errorlevel 1 goto missing_python
python "%fate_entry%" %*
set fate_exit=%errorlevel%
goto done

:py_launcher
py -3 "%fate_entry%" %*
set fate_exit=%errorlevel%
goto done

:missing_python
echo Install Python 3.8 or newer from https://www.python.org/downloads/windows/ and add it to PATH.
if "%~1"=="" pause
popd
exit /b 1

:done
echo.
if "%~1"=="" pause
popd
exit /b %fate_exit%
