#!/usr/bin/env bash
set -euo pipefail

# Instalador completo para rodar DENTRO de um CT Debian/Ubuntu zerado no Proxmox.
# Pensado para internet residencial com portas 80 e 443 bloqueadas:
#   - Nginx escuta HTTPS/WSS em porta alta (padrão: 8443/TCP)
#   - Certificado SSL via Let's Encrypt DNS-01 (não precisa das portas 80/443)
#   - LiveKit mídia em 7882/UDP e fallback 7881/TCP
#
# Uso:
#   chmod +x install.sh
#   ./install.sh

if [[ "${EUID}" -ne 0 ]]; then
    echo "Rode como root (ou com sudo)."
    exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

DOMAIN="${DOMAIN:-}"
HTTPS_PORT="${HTTPS_PORT:-}"
ROOM_SECRET="${ROOM_SECRET:-}"

if [[ -z "${DOMAIN}" ]]; then
    read -rp "Domínio apontado para seu IP público (ex: stream.seudominio.com): " DOMAIN
fi
if [[ -z "${DOMAIN}" ]]; then
    echo "Domínio obrigatório."
    exit 1
fi

if [[ -z "${HTTPS_PORT}" ]]; then
    read -rp "Porta HTTPS/WSS para o Nginx [8443]: " HTTPS_PORT
    HTTPS_PORT="${HTTPS_PORT:-8443}"
fi

if [[ -z "${ROOM_SECRET}" ]]; then
    read -rp "Senha compartilhada do grupo (deixe vazio para gerar automaticamente): " ROOM_SECRET
fi
if [[ -z "${ROOM_SECRET}" ]]; then
    ROOM_SECRET="$(openssl rand -hex 12)"
fi

if [[ "${HTTPS_PORT}" == "443" ]]; then
    PUBLIC_HTTPS_URL="https://${DOMAIN}"
    PUBLIC_WSS_URL="wss://${DOMAIN}"
else
    PUBLIC_HTTPS_URL="https://${DOMAIN}:${HTTPS_PORT}"
    PUBLIC_WSS_URL="wss://${DOMAIN}:${HTTPS_PORT}"
fi

echo "==> [1/6] Instalando pacotes base (Nginx, Certbot + DNS Cloudflare, Node.js, curl, openssl)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates openssl nginx certbot python3-certbot-dns-cloudflare nodejs npm

echo "==> [2/6] Instalando LiveKit Server..."
if ! command -v livekit-server >/dev/null 2>&1; then
    curl -sSL https://get.livekit.io | bash
fi

LIVEKIT_API_KEY="$(openssl rand -hex 12)"
LIVEKIT_API_SECRET="$(openssl rand -hex 24)"

echo "==> [3/6] Configurando /etc/livekit.yaml..."
sed \
    -e "s|__LIVEKIT_API_KEY__|${LIVEKIT_API_KEY}|g" \
    -e "s|__LIVEKIT_API_SECRET__|${LIVEKIT_API_SECRET}|g" \
    "${SCRIPT_DIR}/livekit.yaml" > /etc/livekit.yaml
chmod 600 /etc/livekit.yaml

echo "==> [4/6] Instalando Token Server em /opt/custom-stream/token-server..."
mkdir -p /opt/custom-stream/token-server
cp "${SCRIPT_DIR}/token-server/package.json" /opt/custom-stream/token-server/
cp "${SCRIPT_DIR}/token-server/server.mjs" /opt/custom-stream/token-server/
cp "${SCRIPT_DIR}/token-server/watch.html" /opt/custom-stream/token-server/
(cd /opt/custom-stream/token-server && npm install --omit=dev)

cat > /etc/custom-stream.env <<EOF
PORT=3001
LIVEKIT_API_KEY=${LIVEKIT_API_KEY}
LIVEKIT_API_SECRET=${LIVEKIT_API_SECRET}
LIVEKIT_PUBLIC_URL=${PUBLIC_WSS_URL}
ROOM_SECRET=${ROOM_SECRET}
EOF
chmod 600 /etc/custom-stream.env

echo "==> [5/6] Configurando Nginx (porta ${HTTPS_PORT}/TCP) e serviços systemd..."
sed \
    -e "s|__DOMAIN__|${DOMAIN}|g" \
    -e "s|__HTTPS_PORT__|${HTTPS_PORT}|g" \
    "${SCRIPT_DIR}/nginx/custom-stream.conf" > /etc/nginx/sites-available/custom-stream
ln -sf /etc/nginx/sites-available/custom-stream /etc/nginx/sites-enabled/custom-stream
rm -f /etc/nginx/sites-enabled/default

cp "${SCRIPT_DIR}/systemd/livekit.service" /etc/systemd/system/livekit.service
cp "${SCRIPT_DIR}/systemd/custom-stream-token.service" /etc/systemd/system/custom-stream-token.service
systemctl daemon-reload
systemctl enable --now livekit custom-stream-token

echo "==> [6/6] Certificado SSL (DNS-01 — sem usar portas 80/443)..."
CERT_PATH="/etc/letsencrypt/live/${DOMAIN}/fullchain.pem"
if [[ -f "${CERT_PATH}" ]]; then
    echo "Certificado já encontrado em ${CERT_PATH}. Recarregando Nginx..."
    nginx -t && systemctl enable --now nginx && systemctl reload nginx
else
    echo ""
    echo "Como as portas 80 e 443 estão bloqueadas, emita o SSL via desafio DNS-01:"
    echo ""
    echo "  Opção A (Cloudflare — renovação 100% automática):"
    echo "    1) Crie /etc/letsencrypt/cloudflare.ini com:"
    echo "         dns_cloudflare_api_token = SEU_TOKEN_DNS_EDIT_DO_CLOUDFLARE"
    echo "       chmod 600 /etc/letsencrypt/cloudflare.ini"
    echo "    2) Rode:"
    echo "         certbot certonly --dns-cloudflare --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini -d ${DOMAIN} --deploy-hook 'systemctl reload nginx'"
    echo ""
    echo "  Opção B (Qualquer provedor de DNS — manual via registro TXT):"
    echo "         certbot certonly --manual --preferred-challenges dns -d ${DOMAIN}"
    echo ""
    echo "  Depois de emitir o certificado, ative o Nginx:"
    echo "         nginx -t && systemctl enable --now nginx && systemctl reload nginx"
fi

echo ""
echo "============================================================"
echo " Infra instalada dentro do CT!"
echo "============================================================"
echo " URL para colocar no plugin: ${PUBLIC_HTTPS_URL}"
echo " Senha do grupo (ROOM_SECRET): ${ROOM_SECRET}"
echo ""
echo " Port-forward no roteador (apontando para o IP deste CT):"
echo "   - ${HTTPS_PORT}/TCP  (Nginx HTTPS/WSS)"
echo "   - 7881/TCP          (LiveKit ICE/TCP fallback)"
echo "   - 7882/UDP          (LiveKit WebRTC mídia)"
echo "============================================================"
