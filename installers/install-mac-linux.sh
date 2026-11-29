#!/usr/bin/env bash
set -euo pipefail

# Instalador 1-comando para macOS e Linux (não precisa de Node, pnpm ou Git no PC dos amigos)
# Uso:
#   ./install-mac-linux.sh
#   ZIP_URL="https://..." ./install-mac-linux.sh
#   ./install-mac-linux.sh --uninstall

REPO="Bot016/CustomStream-Discord"
ZIP_URL="${ZIP_URL:-}"
ACTION="--install"
if [[ "${1:-}" == "--uninstall" ]]; then
    ACTION="--uninstall"
fi

OS="$(uname -s)"
case "${OS}" in
    Darwin)
        INSTALL_DIR="${HOME}/Library/Application Support/CustomVencord"
        INSTALLER_BIN="VencordInstallerCli-darwin"
        ;;
    Linux)
        INSTALL_DIR="${HOME}/.local/share/CustomVencord"
        INSTALLER_BIN="VencordInstallerCli-linux"
        ;;
    *)
        echo "Sistema operacional não suportado: ${OS}"
        exit 1
        ;;
esac

mkdir -p "${INSTALL_DIR}"
INSTALLER_PATH="${INSTALL_DIR}/${INSTALLER_BIN}"

echo "==> Baixando ${INSTALLER_BIN} oficial..."
curl -fsSL "https://github.com/Vencord/Installer/releases/latest/download/${INSTALLER_BIN}" -o "${INSTALLER_PATH}"
chmod +x "${INSTALLER_PATH}"

if [[ "${ACTION}" == "--uninstall" ]]; then
    echo "==> Removendo CustomVencord do Discord..."
    VENCORD_USER_DATA_DIR="${INSTALL_DIR}" VENCORD_DEV_INSTALL=1 "${INSTALLER_PATH}" --uninstall
    exit 0
fi

if [[ -z "${ZIP_URL}" ]]; then
    REF="$(curl -fsSL -H 'User-Agent: CustomStream-Installer' "https://api.github.com/repos/${REPO}/commits/main" 2>/dev/null | sed -n 's/.*"sha": "\([0-9a-f]\{40\}\)".*/\1/p' | head -n 1 || true)"
    if [[ -n "${REF}" ]]; then
        echo "==> Última versão no GitHub: ${REF:0:7}"
    else
        REF="main"
    fi
    ZIP_URL="https://raw.githubusercontent.com/${REPO}/${REF}/custom-vencord-dist.zip"
fi

echo "==> Baixando build CustomStream..."
ZIP_PATH="${INSTALL_DIR}/dist.zip"
curl -fsSL -H "Cache-Control: no-cache" "${ZIP_URL}" -o "${ZIP_PATH}"

rm -rf "${INSTALL_DIR}/dist"
echo "==> Extraindo para ${INSTALL_DIR}..."
unzip -oq "${ZIP_PATH}" -d "${INSTALL_DIR}"
rm -f "${ZIP_PATH}"

if [[ ! -f "${INSTALL_DIR}/dist/patcher.js" ]]; then
    echo "Erro: ${INSTALL_DIR}/dist/patcher.js não encontrado após extrair o zip."
    exit 1
fi

echo "==> Injetando no Discord (escolha sua versão do Discord abaixo)..."
VENCORD_USER_DATA_DIR="${INSTALL_DIR}" VENCORD_DEV_INSTALL=1 "${INSTALLER_PATH}" --install

echo ""
echo "Pronto! Feche completamente o Discord e abra novamente."
echo "Ative o plugin 'CustomStream' em Configurações -> Vencord -> Plugins."
