@echo off
setlocal
cd /d "%~dp0.." || exit /b 1

set "APP_PYTHON=run\venv\Scripts\python.exe"
if not exist "%APP_PYTHON%" (
    python -m venv run\venv || goto :failed
)

if exist "run\venv\.requirements-installed.txt" (
    fc /b requirements.txt "run\venv\.requirements-installed.txt" >nul && goto :launch
)

"%APP_PYTHON%" -m pip install -r requirements.txt || goto :failed
copy /y requirements.txt "run\venv\.requirements-installed.txt" >nul || goto :failed

:launch
"%APP_PYTHON%" -c "import fastapi, sqlalchemy, numpy" >nul 2>&1
if errorlevel 1 (
    python -c "import fastapi, sqlalchemy, numpy" || goto :failed
    echo Using the installed Python because the virtual environment could not load its dependencies.
    set "APP_PYTHON=python"
)
"%APP_PYTHON%" main.py --api %*
if errorlevel 1 goto :failed
exit /b 0

:failed
echo InternPilot could not start. Review the error above and see docs\HOW_TO_RUN.md.
pause
exit /b 1
