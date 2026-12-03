@echo off
title Altus Vera LMS — Startup
cd /d "%~dp0"

echo.
echo  ======================================================
echo    ALTUS VERA LMS  ^|  Learn . Grow . Succeed
echo  ======================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo ERROR: Node.js 20 or newer is required. Install it from https://nodejs.org
  pause
  exit /b 1
)

:: ── 1. Install packages (first run only) ───────────────
echo [1/3] Checking packages...
if not exist "server\node_modules" ( call npm --prefix server ci --omit=dev || goto :fail )
if not exist "web\node_modules" ( call npm --prefix web ci || goto :fail )
if not exist "server\.env" (
  echo ERROR: server\.env is missing. Copy server\.env.example to server\.env and fill it in.
  pause
  exit /b 1
)
echo       Done.
echo.

:: ── 2. Start API (applies database migrations on start) ─
echo [2/3] Starting API server on http://localhost:5100 ...
start "Altus Vera LMS API" /min cmd /c "cd /d "%~dp0server" && npm start"
timeout /t 5 /nobreak >nul
echo       Done.
echo.

:: ── 3. Start React dev server ───────────────────────────
echo [3/3] Starting React frontend on http://localhost:5101 ...
start "Altus Vera LMS Web" /min cmd /c "cd /d "%~dp0web" && npm run dev"
timeout /t 4 /nobreak >nul
echo       Done.
echo.

echo  Opening http://localhost:5101 in your browser...
start "" "http://localhost:5101"
echo.
echo  ======================================================
echo    System is running.
echo    API  : http://localhost:5100
echo    Web  : http://localhost:5101
echo    Demo accounts (only when SEED_DEMO_DATA=true):
echo    Registrar: admin@altusvera.lms             /  Admin@123
echo    Lecturer : kperera@altusvera.lk            /  Lecturer@123
echo    Student  : dvdsilva@students.altusvera.lk  /  Student@123
echo  ======================================================
echo.
echo  To stop: close the "Altus Vera LMS API" and "Altus Vera LMS Web" windows.
echo.
pause
exit /b 0

:fail
echo ERROR: npm install failed.
pause
exit /b 1
