@echo off
setlocal

pushd "%~dp0.." >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Could not resolve repository root directory.
    exit /b 1
)

for /f "delims=" %%R in ('git rev-parse --show-toplevel 2^>nul') do set "REPO_ROOT=%%R"
if "%REPO_ROOT%"=="" (
    echo [ERROR] Not inside a Git repository.
    popd >nul 2>&1
    exit /b 1
)

echo [setup] Configuring core.hooksPath = .githooks ...
git config core.hooksPath .githooks
if errorlevel 1 (
    echo [ERROR] Failed to set git config core.hooksPath.
    popd >nul 2>&1
    exit /b 1
)

git ls-files --error-unmatch .githooks/pre-push >nul 2>&1
if not errorlevel 1 (
    echo [setup] Setting executable bit on tracked .githooks/pre-push ...
    git update-index --chmod=+x .githooks/pre-push
    if errorlevel 1 (
        echo [ERROR] Failed to set executable bit on .githooks/pre-push.
        popd >nul 2>&1
        exit /b 1
    )
) else (
    echo [setup] Note: .githooks/pre-push is not yet tracked in git index; skipping chmod+x.
)

for /f "delims=" %%H in ('git config --get core.hooksPath 2^>nul') do set "HOOKS_PATH=%%H"
echo [setup] Verified core.hooksPath = %HOOKS_PATH%

if /I not "%HOOKS_PATH%"==".githooks" (
    echo [ERROR] Verification failed: expected .githooks, got '%HOOKS_PATH%'.
    popd >nul 2>&1
    exit /b 1
)

echo [setup] Git hooks configured successfully.
popd >nul 2>&1
exit /b 0
