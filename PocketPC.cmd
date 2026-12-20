@echo off
setlocal
cd /d "%~dp0"
node -e "if(+process.versions.node.split('.')[0]<24)process.exit(1)" >nul 2>nul
if errorlevel 1 (
  echo Node.js 24 or newer is required.
  pause
  exit /b 1
)
node --input-type=module -e "await import('@simplewebauthn/server')" >nul 2>nul
if errorlevel 1 (
  echo Installing pinned PocketPC dependencies...
  call npm.cmd ci --ignore-scripts
  if errorlevel 1 goto finished
)
if not defined POCKETPC_CONFIG set "POCKETPC_CONFIG=%~dp0.pocketpc\config.json"
if not exist "%POCKETPC_CONFIG%" (
  call npm.cmd run setup
  if errorlevel 1 goto finished
  if not exist "%POCKETPC_CONFIG%" goto finished
)
call npm.cmd start
:finished
echo.
echo PocketPC has stopped.
pause
