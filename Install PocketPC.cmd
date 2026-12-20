@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0"
set "POCKETPC_NODE=node"
if exist "%~dp0runtime\node.exe" set "POCKETPC_NODE=%~dp0runtime\node.exe"
"%POCKETPC_NODE%" -e "if(+process.versions.node.split('.')[0]<24)process.exit(1)" >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 24 or newer first.
  pause
  exit /b 1
)
"%POCKETPC_NODE%" scripts/distribution.mjs install
if errorlevel 1 (
  pause
  exit /b 1
)
pause
