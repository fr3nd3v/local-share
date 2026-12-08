@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1

where node.exe >nul 2>&1
if errorlevel 1 goto :need_node
node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major === 24 && minor >= 2 ? 0 : 1)"
if errorlevel 1 goto :need_node

where npm.cmd >nul 2>&1
if errorlevel 1 goto :need_npm

set "PNPM_PACKAGE="
for /f "usebackq delims=" %%V in (`node -p "require('./package.json').packageManager"`) do set "PNPM_PACKAGE=%%V"
if not defined PNPM_PACKAGE goto :bad_project

echo Installing LocalShare dependencies...
call npm.cmd exec --yes --package="%PNPM_PACKAGE%" -- pnpm install --frozen-lockfile --prod=false
if errorlevel 1 goto :failed

echo Building LocalShare...
call npm.cmd exec --yes --package="%PNPM_PACKAGE%" -- pnpm run build
if errorlevel 1 goto :failed

echo Setup complete. Run START.bat to see the addresses for this computer and other devices.
popd
exit /b 0

:need_node
echo LocalShare requires Node.js 24 LTS ^(24.2 or newer in the 24.x series^) on PATH. 1>&2
goto :failed

:need_npm
echo npm is missing. Install Node.js 24 LTS with its bundled npm. 1>&2
goto :failed

:bad_project
echo Could not read packageManager from package.json. Run SETUP.bat from the LocalShare folder. 1>&2

:failed
echo LocalShare setup failed. See the messages above before retrying. 1>&2
popd
pause
exit /b 1
