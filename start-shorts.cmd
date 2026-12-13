@echo off
setlocal
pushd "%~dp0" || exit /b 1
set "HF_HUB_OFFLINE=1"
echo Open http://127.0.0.1:8081/shorts after startup. Press Ctrl+C to stop.
".venv\Scripts\python.exe" -m uvicorn main:app --host 127.0.0.1 --port 8081
if errorlevel 1 pause
popd
