@echo off
setlocal
cd /d "%~dp0"
where docker >nul 2>nul
if errorlevel 1 (
  echo Docker Desktop is required.
  exit /b 1
)
docker compose version >nul 2>nul
if errorlevel 1 (
  echo Docker Compose v2 is required.
  exit /b 1
)
if not exist .env (
  powershell -NoProfile -Command "$b=New-Object byte[] 24; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); $p=([BitConverter]::ToString($b)).Replace('-','').ToLower(); (Get-Content '.env.example') -replace '^POSTGRES_PASSWORD=.*', ('POSTGRES_PASSWORD='+$p) | Set-Content -Encoding Ascii '.env'"
  if errorlevel 1 exit /b 1
  echo Created .env with a random database password.
)
docker compose up -d --build --wait
if errorlevel 1 exit /b 1
for /f %%A in ('docker compose port fate 8787') do echo Fate is ready at http://%%A/
