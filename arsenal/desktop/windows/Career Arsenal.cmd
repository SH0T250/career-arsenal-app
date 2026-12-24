@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
for %%I in ("%SCRIPT_DIR%..\..\..") do set "REPO_ROOT=%%~fI"
node "%REPO_ROOT%\arsenal\scripts\launch.ts" %*
exit /b %ERRORLEVEL%
