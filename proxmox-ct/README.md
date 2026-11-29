# Infra Completa — CT (LXC) no Proxmox

Esta pasta contém **100% da infraestrutura do servidor**, pensada para rodar isolada dentro de **um único CT (LXC) Debian 12 ou Ubuntu 22.04/24.04** no seu Proxmox, **sem depender das portas 80 e 443**.

Tudo roda dentro do mesmo CT:
- **Nginx** (HTTPS + WSS em porta alta, padrão `8443/TCP`)
- **Certbot via DNS-01** (emite certificado Let's Encrypt válido sem precisar da porta 80/443)
- **LiveKit Server** (sinalização local em `127.0.0.1:7880`, mídia em `7882/UDP` e fallback `7881/TCP`)
- **Token Server** (API Node.js local em `127.0.0.1:3001`, valida a senha do grupo e gera o JWT)

## Recursos recomendados para o CT no Proxmox
- **Template:** Debian 12 ou Ubuntu 24.04 (unprivileged CT funciona normal)
- **CPU:** 1–2 cores
- **RAM:** 512 MB – 1 GB (em uso normal consome ~120 MB)
- **Disco:** 4–8 GB
- **Rede:** IP estático na sua LAN (para o port-forward do roteador)

## Instalação no CT

1. Copie a pasta `proxmox-ct/` para dentro do CT (ex: via `scp` ou `pct push`).
2. Dentro do CT, rode:

```bash
cd proxmox-ct
chmod +x install.sh
./install.sh
```

Ele vai perguntar:
- Seu domínio (ex: `stream.seudominio.com`)
- A porta HTTPS/WSS do Nginx (padrão `8443`)
- A senha do grupo (`ROOM_SECRET`, ou gera uma automaticamente)

## Emitir o certificado SSL (sem porta 80/443)

### Opção A: Domínio no Cloudflare (recomendado — renova sozinho)
1. No painel do Cloudflare, gere um API Token com permissão **Zone → DNS → Edit** para o seu domínio.
2. No CT:
```bash
cat > /etc/letsencrypt/cloudflare.ini <<EOF
dns_cloudflare_api_token = SEU_TOKEN_AQUI
EOF
chmod 600 /etc/letsencrypt/cloudflare.ini

certbot certonly \
  --dns-cloudflare \
  --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini \
  -d stream.seudominio.com \
  --deploy-hook "systemctl reload nginx"
```

### Opção B: Qualquer outro DNS (manual via registro TXT)
```bash
certbot certonly --manual --preferred-challenges dns -d stream.seudominio.com
```
*(Ele vai te dar um registro TXT `_acme-challenge.stream` para criar no seu painel de DNS.)*

### Subir o Nginx após gerar o certificado
```bash
nginx -t && systemctl enable --now nginx && systemctl reload nginx
```

## Port-forward no roteador (apontando para o IP do CT)
- `8443/TCP` (ou a porta escolhida) — Nginx HTTPS/WSS
- `7881/TCP` — LiveKit ICE/TCP fallback
- `7882/UDP` — LiveKit mídia WebRTC (porta única)

> **Dica Cloudflare:** se usar Cloudflare no domínio, deixe a nuvem **CINZA (DNS Only)** no registro A de `stream.seudominio.com`, porque o proxy laranja do Cloudflare não repassa UDP (`7882/UDP`) para o WebRTC.

## Verificação rápida
```bash
systemctl status nginx livekit custom-stream-token
curl https://stream.seudominio.com:8443/api/health
```
Deve retornar `{"ok":true}`.
