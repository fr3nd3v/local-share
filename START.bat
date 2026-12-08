@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1

where node.exe >nul 2>&1
if errorlevel 1 goto :need_node
node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major === 24 && minor >= 2 ? 0 : 1)"
if errorlevel 1 goto :need_node

if not exist "node_modules\fastify\package.json" goto :need_setup
if not exist "dist\apps\server\src\index.js" goto :need_setup
if not exist "dist\web\index.html" goto :need_setup

echo Starting LocalShare. The default local address is http://127.0.0.1:8443
echo Press Ctrl+C to stop the server.
node --enable-source-maps "dist/apps/server/src/index.js"
set "START_STATUS=%ERRORLEVEL%"
popd
if "%START_STATUS%"=="0" exit /b 0
echo LocalShare exited with code %START_STATUS%. See the messages above. 1>&2
pause
exit /b %START_STATUS%

:need_node
echo LocalShare requires Node.js 24 LTS ^(24.2 or newer in the 24.x series^) on PATH. 1>&2
goto :failed

:need_setup
echo LocalShare has not been built. Run SETUP.bat first. 1>&2

:failed
popd
pause
exit /b 1
