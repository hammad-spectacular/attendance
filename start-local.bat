@echo off
setlocal

cd /d "%~dp0"

echo Starting The Eye locally...

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required but was not found in PATH.
  echo Install Node.js LTS, then run this file again.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installing npm dependencies...
  call npm install
  if errorlevel 1 (
    echo Dependency installation failed.
    pause
    exit /b 1
  )
)

set PORT=3000
set APP_URL=http://localhost:3000

start "The Eye Server" cmd /k "cd /d ""%~dp0"" && npm start"

echo Waiting for the server...
set /a attempts=0
:WAIT_FOR_SERVER
set /a attempts+=1
curl.exe --silent --fail --max-time 2 http://localhost:3000/ >nul 2>nul
if not errorlevel 1 goto SERVER_READY
if %attempts% GEQ 30 (
  echo The server did not respond on http://localhost:3000.
  echo Check the server window for database or startup errors.
  pause
  exit /b 1
)
timeout /t 1 /nobreak >nul
goto WAIT_FOR_SERVER

:SERVER_READY
start "" "http://localhost:3000/"

echo.
echo Web app: http://localhost:3000
echo.
echo The server is running in a separate window. Close that window to stop it.
echo.
exit /b 0
