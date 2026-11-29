/*
 * CustomStream - Vencord Userplugin
 *
 * Coloque esta pasta em: Vencord/src/userplugins/customStream/
 * Instale a dependência no repositório do Vencord: pnpm add livekit-client
 */

import "./styles.css";

import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { findByProps } from "@webpack";
import { FluxDispatcher, React, ReactDOM, SelectedChannelStore, UserStore } from "@webpack/common";
import type { VideoCodec } from "livekit-client";

import { CustomStreamManager, ResolutionPreset } from "./streamManager";
import { StreamOverlay } from "./StreamOverlay";

const logger = new Logger("CustomStream");

const Native = (typeof VencordNative !== "undefined"
    ? VencordNative.pluginHelpers?.CustomStream
    : undefined) as PluginNative<typeof import("./native")> | undefined;

export const settings = definePluginSettings({
    serverUrl: {
        type: OptionType.STRING,
        description: "URL do seu servidor de stream (ex: https://stream.lorenzo.bot:8443)",
        default: "https://stream.lorenzo.bot:8443",
        placeholder: "https://stream.lorenzo.bot:8443",
    },
    localServerIp: {
        type: OptionType.STRING,
        description: "IP local do servidor na sua LAN (opcional — só para quem está na mesma rede do servidor sem NAT Loopback)",
        default: "",
        placeholder: "ex: 192.168.1.50 (deixe vazio fora de casa)",
    },
    roomSecret: {
        type: OptionType.STRING,
        description: "Senha compartilhada do grupo (ROOM_SECRET do servidor)",
        default: "",
        placeholder: "sua-senha-secreta",
    },
    defaultResolution: {
        type: OptionType.SELECT,
        description: "Resolução padrão ao transmitir",
        options: [
            { label: "720p", value: "720p" },
            { label: "1080p (Recomendado)", value: "1080p", default: true },
            { label: "1440p", value: "1440p" },
            { label: "4K", value: "4k" },
        ],
    },
    defaultFps: {
        type: OptionType.SELECT,
        description: "FPS padrão",
        options: [
            { label: "30 FPS", value: 30 },
            { label: "60 FPS", value: 60, default: true },
        ],
    },
    defaultBitrateMbps: {
        type: OptionType.SELECT,
        description: "Bitrate máximo padrão",
        options: [
            { label: "4 Mbps", value: 4 },
            { label: "8 Mbps (Recomendado)", value: 8, default: true },
            { label: "12 Mbps", value: 12 },
            { label: "16 Mbps", value: 16 },
            { label: "20 Mbps", value: 20 },
        ],
    },
    defaultCodec: {
        type: OptionType.SELECT,
        description: "Codec de vídeo preferido",
        options: [
            { label: "VP8 (Mais rápido/estável no Linux)", value: "vp8", default: true },
            { label: "H.264 (Melhor GPU no Windows/Mac)", value: "h264" },
            { label: "VP9", value: "vp9" },
            { label: "AV1", value: "av1" },
        ],
    },
    autoDisconnectOnLeaveVoice: {
        type: OptionType.BOOLEAN,
        description: "Desconectar da stream automaticamente ao sair do canal de voz",
        default: true,
    },
});

const manager = new CustomStreamManager();
let mountContainer: HTMLDivElement | null = null;
let reactRoot: { render: (node: React.ReactNode) => void; unmount: () => void } | null = null;

function RootWrapper() {
    const [voiceChannelId, setVoiceChannelId] = React.useState<string | null>(
        () => SelectedChannelStore.getVoiceChannelId() ?? null
    );

    React.useEffect(() => {
        const onVoiceStateUpdate = () => {
            const currentId = SelectedChannelStore.getVoiceChannelId() ?? null;
            setVoiceChannelId(prev => {
                if (prev && !currentId && settings.store.autoDisconnectOnLeaveVoice) {
                    void manager.disconnect();
                }
                return currentId;
            });
        };

        FluxDispatcher.subscribe("VOICE_STATE_UPDATES", onVoiceStateUpdate);
        FluxDispatcher.subscribe("VOICE_CHANNEL_SELECT", onVoiceStateUpdate);
        return () => {
            FluxDispatcher.unsubscribe("VOICE_STATE_UPDATES", onVoiceStateUpdate);
            FluxDispatcher.unsubscribe("VOICE_CHANNEL_SELECT", onVoiceStateUpdate);
        };
    }, []);

    const handleConnectRoom = React.useCallback(async () => {
        const channelId = SelectedChannelStore.getVoiceChannelId();
        if (!channelId) {
            throw new Error("Entre em um canal de voz no Discord primeiro.");
        }

        const serverUrl = settings.store.serverUrl.trim();
        const secret = settings.store.roomSecret.trim();

        if (!serverUrl || !secret) {
            throw new Error("Configure a URL do servidor e a senha nas opções do plugin CustomStream.");
        }

        const currentUser = UserStore.getCurrentUser();
        const identity = currentUser?.id ?? `user-${Math.random().toString(36).slice(2, 8)}`;
        const displayName = currentUser?.globalName || currentUser?.username || "Amigo";
        const roomName = `vc-${channelId}`;

        const payload = {
            serverUrl,
            localServerIp: settings.store.localServerIp.trim(),
            secret,
            roomName,
            identity,
            displayName,
        };

        let tokenData: { ok: boolean; token?: string; livekitUrl?: string; error?: string };

        if (Native?.requestStreamToken) {
            // Usa processo Node/Electron (evita bloqueio de CORS/CSP)
            tokenData = await Native.requestStreamToken(payload);
        } else {
            // Fallback para Vencord Web / navegador
            const baseUrl = serverUrl.replace(/\/+$/, "");
            const res = await fetch(`${baseUrl}/api/token`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    secret: payload.secret,
                    roomName: payload.roomName,
                    identity: payload.identity,
                    displayName: payload.displayName,
                }),
            });
            const json = await res.json().catch(() => ({}));
            tokenData = res.ok
                ? { ok: true, token: json.token, livekitUrl: json.livekitUrl }
                : { ok: false, error: json?.error || `HTTP ${res.status}` };
        }

        if (!tokenData.ok || !tokenData.token || !tokenData.livekitUrl) {
            throw new Error(tokenData.error || "Falha ao obter token do servidor de stream.");
        }

        await manager.connect(tokenData.livekitUrl, tokenData.token, roomName);
    }, []);

    const handleRequestDesktopSources = React.useCallback(async () => {
        if (!Native?.getDesktopSources) return null;
        const res = await Native.getDesktopSources();
        if (!res.ok) {
            logger.warn("desktopCapturer falhou:", res.error);
            return null;
        }
        return res.sources ?? null;
    }, []);

    return (
        <StreamOverlay
            manager={manager}
            voiceChannelId={voiceChannelId}
            defaultResolution={(settings.store.defaultResolution as ResolutionPreset) || "1080p"}
            defaultFps={Number(settings.store.defaultFps) || 60}
            defaultBitrateMbps={Number(settings.store.defaultBitrateMbps) || 8}
            defaultCodec={(settings.store.defaultCodec as VideoCodec) || "h264"}
            onConnectRoom={handleConnectRoom}
            onRequestDesktopSources={handleRequestDesktopSources}
        />
    );
}

function mountOverlay() {
    if (mountContainer) return;

    mountContainer = document.createElement("div");
    mountContainer.id = "vencord-custom-stream-root";
    document.body.appendChild(mountContainer);

    const createRootFn =
        (ReactDOM as any)?.createRoot ??
        findByProps("createRoot")?.createRoot;

    if (typeof createRootFn === "function") {
        reactRoot = createRootFn(mountContainer);
        reactRoot!.render(React.createElement(RootWrapper));
    } else if (typeof (ReactDOM as any)?.render === "function") {
        (ReactDOM as any).render(React.createElement(RootWrapper), mountContainer);
    } else {
        logger.error("Não foi possível encontrar ReactDOM.createRoot/render para montar o overlay.");
    }
}

function unmountOverlay() {
    void manager.disconnect();

    if (reactRoot) {
        try {
            reactRoot.unmount();
        } catch {
            // Ignora erro ao desmontar
        }
        reactRoot = null;
    } else if (mountContainer && typeof (ReactDOM as any)?.unmountComponentAtNode === "function") {
        (ReactDOM as any).unmountComponentAtNode(mountContainer);
    }

    if (mountContainer) {
        mountContainer.remove();
        mountContainer = null;
    }
}

export default definePlugin({
    name: "CustomStream",
    description: "Sistema próprio de compartilhamento de tela em alta qualidade via LiveKit.",
    authors: [{ name: "Você", id: 0n }],
    settings,

    start() {
        logger.info("CustomStream iniciado.");
        mountOverlay();
    },

    stop() {
        logger.info("CustomStream finalizado.");
        unmountOverlay();
    },
});
