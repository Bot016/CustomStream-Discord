# CustomStream — Userplugin para Vencord

Pasta completamente independente da infraestrutura do servidor: contém apenas o plugin do cliente para o Discord (Vencord).

## Instalação no Vencord

1. Clone o Vencord e adicione a dependência `livekit-client`:
```bash
git clone https://github.com/Vendicated/Vencord.git
cd Vencord
pnpm install
pnpm add livekit-client
```

2. Copie a pasta `customStream/` para dentro de:
```text
Vencord/src/userplugins/customStream/
```

3. **(Se o Discord Desktop bloquear WebSocket por CSP)**
   Em `Vencord/src/main/csp/index.ts`, adicione o domínio/porta do seu servidor em `CspPolicies`:
   ```ts
   "stream.seudominio.com:8443": ConnectSrc,
   ```

4. Compile e injete no Discord:
```bash
pnpm build
pnpm inject
```

5. No Discord, abra **Configurações → Vencord → Plugins → CustomStream**, ative o plugin e preencha:
   - **URL do servidor:** `https://stream.seudominio.com:8443`
   - **Senha compartilhada do grupo:** a mesma `ROOM_SECRET` exibida pelo instalador do CT.

6. Entre em um canal de voz e clique no botão flutuante **Stream** no canto inferior direito (ou `Ctrl+Shift+S`).
