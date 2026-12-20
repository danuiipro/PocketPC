@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0"
if exist "%~dp0runtime\node.exe" (
  "%~dp0runtime\node.exe" "%~dp0recovery.ts" %*
) else (
  node "%~dp0recovery.ts" %*
)
set "POCKETPC_EXIT=%errorlevel%"
pause
exit /b %POCKETPC_EXIT%
