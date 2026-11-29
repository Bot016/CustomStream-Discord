param(
    [string]$ZipUrl = "",
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$Repo = "Bot016/CustomStream-Discord"
$InstallDir = Join-Path $env:LOCALAPPDATA "CustomVencord"
$DistDir = Join-Path $InstallDir "dist"
$ZipPath = Join-Path $InstallDir "dist.zip"
$InstallerExe = Join-Path $InstallDir "VencordInstallerCli.exe"

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

# Fecha Discord (inclusive da bandeja) para evitar arquivos travados ou JS antigo em memoria
$discordProcs = Get-Process -Name "Discord","DiscordPTB","DiscordCanary" -ErrorAction SilentlyContinue
if ($discordProcs) {
    Write-Host "==> Fechando Discord em execucao..." -ForegroundColor Yellow
    $discordProcs | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}

Write-Host "==> Baixando VencordInstallerCli oficial..." -ForegroundColor Cyan
Invoke-WebRequest -Uri "https://github.com/Vencord/Installer/releases/latest/download/VencordInstallerCli.exe" -OutFile $InstallerExe

$env:VENCORD_USER_DATA_DIR = $InstallDir
$env:VENCORD_DEV_INSTALL = "1"

try {
    if ($Uninstall) {
        Write-Host "==> Removendo CustomVencord do Discord..." -ForegroundColor Yellow
        & $InstallerExe --uninstall
        exit $LASTEXITCODE
    }

    if (-not $ZipUrl) {
        $Ref = "main"
        try {
            $commit = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/commits/main" -Headers @{ "User-Agent" = "CustomStream-Installer" }
            if ($commit.sha) {
                $Ref = $commit.sha
                Write-Host "==> Ultima versao no GitHub: $($Ref.Substring(0, 7))" -ForegroundColor Cyan
            }
        } catch {
            Write-Host "==> Aviso: nao foi possivel consultar SHA via API, usando branch main." -ForegroundColor Yellow
        }
        $ZipUrl = "https://raw.githubusercontent.com/$Repo/$Ref/custom-vencord-dist.zip"
    }

    Write-Host "==> Baixando build CustomStream..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipPath -Headers @{ "Cache-Control" = "no-cache" }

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
    & $InstallerExe --install
} finally {
    Remove-Item Env:VENCORD_USER_DATA_DIR -ErrorAction SilentlyContinue
    Remove-Item Env:VENCORD_DEV_INSTALL -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Pronto! Abra o Discord novamente." -ForegroundColor Green
Write-Host "Ative o plugin 'CustomStream' em Configuracoes -> Vencord -> Plugins." -ForegroundColor Green
