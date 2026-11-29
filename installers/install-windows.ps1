param(
    [string]$ZipUrl = "https://raw.githubusercontent.com/Bot016/CustomStream-Discord/main/custom-vencord-dist.zip",
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$InstallDir = Join-Path $env:LOCALAPPDATA "CustomVencord"
$DistDir = Join-Path $InstallDir "dist"
$ZipPath = Join-Path $InstallDir "dist.zip"
$InstallerExe = Join-Path $InstallDir "VencordInstallerCli.exe"

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

Write-Host "==> Baixando VencordInstallerCli oficial..." -ForegroundColor Cyan
Invoke-WebRequest -Uri "https://github.com/Vencord/Installer/releases/latest/download/VencordInstallerCli.exe" -OutFile $InstallerExe

$env:VENCORD_USER_DATA_DIR = $InstallDir
$env:VENCORD_DEV_INSTALL = "1"

if ($Uninstall) {
    Write-Host "==> Removendo CustomVencord do Discord..." -ForegroundColor Yellow
    & $InstallerExe --uninstall
    exit $LASTEXITCODE
}

Write-Host "==> Baixando build CustomStream ($ZipUrl)..." -ForegroundColor Cyan
Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipPath

if (Test-Path $DistDir) {
    Remove-Item -Recurse -Force $DistDir
}

Write-Host "==> Extraindo para $InstallDir..." -ForegroundColor Cyan
Expand-Archive -Path $ZipPath -DestinationPath $InstallDir -Force
Remove-Item -Force $ZipPath

if (-not (Test-Path (Join-Path $DistDir "patcher.js"))) {
    throw "Erro: dist/patcher.js nao encontrado apos extrair o zip."
}

Write-Host "==> Injetando no Discord (escolha sua versao do Discord abaixo)..." -ForegroundColor Green
try {
    & $InstallerExe --install
} finally {
    Remove-Item Env:VENCORD_USER_DATA_DIR -ErrorAction SilentlyContinue
    Remove-Item Env:VENCORD_DEV_INSTALL -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Pronto! Feche completamente o Discord (inclusive da bandeja) e abra novamente." -ForegroundColor Green
Write-Host "Ative o plugin 'CustomStream' em Configuracoes -> Vencord -> Plugins." -ForegroundColor Green
