@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js nao encontrado. Instale Node.js 20 ou superior.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Dependencias ainda nao instaladas. Execute instalar.bat primeiro.
  pause
  exit /b 1
)
npm start
pause
