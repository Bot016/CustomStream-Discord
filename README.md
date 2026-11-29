# CustomStream-Discord

Sistema próprio de compartilhamento de tela em alta qualidade (1080p/1440p/4K, 60 FPS, até 20 Mbps, H.264/VP9/AV1) para usar com amigos no Discord via **Vencord** + **LiveKit** self-hosted.

---

## Instalação rápida para amigos (1 comando — não precisa de Node, pnpm nem Git)

### Windows (PowerShell)
Abra o **PowerShell** e cole:
```powershell
irm https://raw.githubusercontent.com/Bot016/CustomStream-Discord/main/installers/install-windows.ps1 | iex
```

### macOS e Linux (Terminal)
Abra o **Terminal** e cole:
```bash
curl -fsSL https://raw.githubusercontent.com/Bot016/CustomStream-Discord/main/installers/install-mac-linux.sh | bash
```

### Como ativar no Discord
1. Feche completamente o Discord (inclusive na bandeja do sistema) e abra novamente.
2. Vá em **Configurações (⚙️) → Vencord → Plugins**.
3. Ative **CustomStream** e clique na engrenagem (⚙️) dele:
   - **URL do servidor:** `https://stream.lorenzo.bot:8443`
   - **Senha compartilhada do grupo:** peça ao host do servidor.
4. Entre em um canal de voz e clique no próprio botão **"Compartilhar sua tela"** do Discord (ou no painel **CustomStream** no canto inferior esquerdo / atalho `Ctrl + Shift + S`). *(Segure `Shift + Clique` no botão do Discord caso queira abrir o compartilhamento original.)*

---

## Estrutura do repositório

- `installers/` — Instaladores de 1 comando para Windows, macOS e Linux + empacotador de build (`build-release-zip.sh`).
- `custom-vencord-dist.zip` — Build pré-compilada do Vencord já com o plugin `CustomStream` e CSP liberado.
- `vencord-plugin/` — Código-fonte do userplugin `CustomStream` ([README](vencord-plugin/README.md)).
- `proxmox-ct/` — Infraestrutura completa e autocontida do servidor para rodar em um CT no Proxmox (Nginx + Certbot DNS-01 + LiveKit + Token Server) ([README](proxmox-ct/README.md)).
