@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Instalando dependencias do Shopee Atendimento...
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js nao encontrado. Instale Node.js 20 ou superior e tente novamente.
  pause
  exit /b 1
)
node -v
npm install
if errorlevel 1 (
  echo Falha na instalacao. Confira sua conexao e a versao do Node.js.
  pause
  exit /b 1
)
echo Instalacao concluida.
pause
