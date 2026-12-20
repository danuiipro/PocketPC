@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0"
echo PocketPC tools
echo 1. Configure workspace
echo 2. Manage devices
echo 3. Manage authentication
echo 4. Configure private network
echo 5. Check connection
echo 6. Compact database
echo 0. Exit
choice /c 1234560 /n /m "Choose an option: "
if errorlevel 7 exit /b 0
if errorlevel 6 (call npm.cmd run compact & goto finished)
if errorlevel 5 (call npm.cmd run connection & goto finished)
if errorlevel 4 (call npm.cmd run network & goto finished)
if errorlevel 3 (call npm.cmd run auth & goto finished)
if errorlevel 2 (call npm.cmd run devices & goto finished)
if errorlevel 1 call npm.cmd run setup
:finished
pause
