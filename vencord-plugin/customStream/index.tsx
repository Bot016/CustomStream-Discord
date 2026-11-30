/*
 * CustomStream - Vencord Userplugin (Injeção Nativa na Engine de Vídeo do Discord)
 *
 * - Injeta streams do LiveKit diretamente no ChannelRTCStore + MediaEngineStore.getVideoComponent()
 *   para que a transmissão apareça DENTRO do próprio card do usuário no Discord (DM, servidor,
 *   grade, foco, tela cheia, popout e PiP 100% nativos do Discord!).
 * - Botão dedicado "Transmitir" na barra do CustomStream acima do AccountPanel (canto inferior esquerdo).
 * - Selo "AO VIVO" na lista lateral do canal de voz.
 */

import "./styles.css";

import { definePluginSettings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { findByProps } from "@webpack";
import { ChannelRouter, FluxDispatcher, React, ReactDOM, SelectedChannelStore, UserStore } from "@webpack/common";
import { ConnectionState, VideoCodec } from "livekit-client";

import { GoLiveModal } from "./GoLiveModal";
import {
    getActiveWatchingUserId,
    installNativeVideoBridge,
    NativeTilePortalHost,
    notifyNativeBridgeChanged,
    pruneInactiveWatchers,
    resetAllWatching,
    setUserWatching,
    subscribeViewerPrefs,
    syncRemoteAudioElements,
    uninstallNativeVideoBridge,
} from "./NativeVideoBridge";
import {
    CustomStreamManager,
    getSupportedSendCodecs,
    pickBestSupportedCodec,
    ResolutionPreset,
    StreamPublishOptions,
} from "./streamManager";
import { VoiceLiveBadge, VoicePanelBar } from "./VoicePanelBar";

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
    overrideDiscordShareButton: {
        type: OptionType.BOOLEAN,
        description: "Substituir também o botão nativo 'Compartilhe sua tela' do Discord (opcional; desativado por padrão)",
        default: false,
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
        description: "Codec de vídeo preferido (Auto usa AV1 — compatível com Windows, Linux e Mac)",
        options: [
            { label: "Automático (AV1 · Recomendado)", value: "auto", default: true },
            { label: "AV1 (Universal · Alta qualidade)", value: "av1" },
            { label: "H.264 (Windows / Vesktop)", value: "h264" },
            { label: "VP8 (Fallback leve)", value: "vp8" },
            { label: "VP9", value: "vp9" },
        ],
    },
});

const manager = new CustomStreamManager();

interface UiState {
    voiceChannelId: string | null;
    goLiveModalOpen: boolean;
}

const uiState: UiState = {
    voiceChannelId: null,
    goLiveModalOpen: false,
};

const uiListeners = new Set<() => void>();
function emitUi() {
    for (const fn of uiListeners) fn();
}

function useUiState(): UiState {
    const [, forceUpdate] = React.useReducer(x => x + 1, 0);
    React.useEffect(() => {
        uiListeners.add(forceUpdate);
        return () => {
            uiListeners.delete(forceUpdate);
        };
    }, []);
    return { ...uiState };
}

let connectingChannelId: string | null = null;
let connectingPromise: Promise<void> | null = null;

async function connectToVoiceRoom(channelId: string): Promise<void> {
    const snap = manager.getSnapshot();
    const targetRoom = `vc-${channelId}`;

    if (snap.connectionState === ConnectionState.Connected && snap.roomName === targetRoom) {
        return;
    }
    if (connectingChannelId === channelId && connectingPromise) {
        return connectingPromise;
    }

    const rawUrl = settings.store.serverUrl.trim();
    const secret = settings.store.roomSecret.trim();
    if (!rawUrl || !secret) {
        return;
    }
    const serverUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;

    connectingChannelId = channelId;
    const run = (async () => {
        try {
            const currentUser = UserStore.getCurrentUser();
            const identity = currentUser?.id ?? `user-${Math.random().toString(36).slice(2, 8)}`;
            const displayName = currentUser?.globalName || currentUser?.username || "Amigo";

            const payload = {
                serverUrl,
                localServerIp: settings.store.localServerIp.trim(),
                secret,
                roomName: targetRoom,
                identity,
                displayName,
            };

            let tokenData: { ok: boolean; token?: string; livekitUrl?: string; error?: string };

            if (Native?.requestStreamToken) {
                tokenData = await Native.requestStreamToken(payload);
            } else {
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

            if (SelectedChannelStore.getVoiceChannelId() !== channelId) {
                return;
            }

            await manager.connect(tokenData.livekitUrl, tokenData.token, targetRoom);
        } finally {
            if (connectingChannelId === channelId) {
                connectingChannelId = null;
                connectingPromise = null;
            }
        }
    })();

    connectingPromise = run;
    return run;
}

async function requestDesktopSources() {
    if (!Native?.getDesktopSources) return null;
    const res = await Native.getDesktopSources();
    if (!res.ok) {
        logger.warn("desktopCapturer falhou:", res.error);
        return null;
    }
    return res.sources ?? null;
}

function focusVoiceChannel() {
    const vcId = SelectedChannelStore.getVoiceChannelId();
    if (!vcId) return;
    try {
        ChannelRouter.transitionToChannel(vcId);
    } catch {
        // Ignora se já estiver no canal
    }
}

function openGoLiveModal() {
    const channelId = SelectedChannelStore.getVoiceChannelId();
    if (!channelId) return;
    uiState.goLiveModalOpen = true;
    emitUi();
}

function closeGoLiveModal() {
    uiState.goLiveModalOpen = false;
    emitUi();
}

function syncChannelState() {
    const vcId = SelectedChannelStore.getVoiceChannelId() ?? null;
    const prevVc = uiState.voiceChannelId;

    uiState.voiceChannelId = vcId;

    if (prevVc !== vcId) {
        if (!vcId) {
            resetAllWatching();
            void manager.disconnect();
            notifyNativeBridgeChanged();
        } else {
            resetAllWatching();
            void connectToVoiceRoom(vcId).catch(err => {
                logger.warn("Auto-conexão falhou:", err);
            });
            notifyNativeBridgeChanged();
        }
    }

    emitUi();
}

function handleDocumentClickCapture(e: MouseEvent) {
    if (!settings.store.overrideDiscordShareButton || e.shiftKey) return;
    if (!SelectedChannelStore.getVoiceChannelId()) return;

    const target = e.target as HTMLElement | null;
    const btn = target?.closest("button, [role='button']") as HTMLElement | null;
    if (!btn) return;

    if (btn.closest(".cs-modal, .cs-panel-bar, .cs-tile-card")) return;

    const labels = [
        btn.getAttribute("aria-label") || "",
        btn.getAttribute("title") || "",
        btn.querySelector("[aria-label]")?.getAttribute("aria-label") || "",
        btn.parentElement?.getAttribute("aria-label") || "",
        btn.textContent?.trim() || "",
    ].join(" ");

    if (/compartilh\w*.{0,20}tela|share.{0,20}screen|transmit\w*.{0,20}tela/i.test(labels)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        openGoLiveModal();
    }
}

function handleKeyDown(e: KeyboardEvent) {
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "s") {
        if (SelectedChannelStore.getVoiceChannelId()) {
            e.preventDefault();
            openGoLiveModal();
        }
    }
}

function resolveDefaultCodec(): VideoCodec {
    const configured = settings.store.defaultCodec;
    if (configured && configured !== "auto") {
        return pickBestSupportedCodec(configured as VideoCodec);
    }
    const supported = getSupportedSendCodecs();
    // AV1 funciona em todos os clientes (Windows, Linux oficial/Vesktop e Mac M-series) sem depender de H.264 no Electron
    if (supported.has("av1")) return "av1";
    if (supported.has("h264")) return "h264";
    return "vp8";
}

function ModalRootContainer() {
    const ui = useUiState();
    const [snap, setSnap] = React.useState(() => manager.getSnapshot());
    React.useEffect(() => manager.subscribe(setSnap), []);

    return (
        <>
            <NativeTilePortalHost
                manager={manager}
                voiceChannelId={ui.voiceChannelId}
                onStopSharing={() => {
                    void manager.stopScreenShare().then(() => notifyNativeBridgeChanged());
                }}
                onOpenSettings={openGoLiveModal}
            />

            {ui.goLiveModalOpen && (
                <GoLiveModal
                    initialOptions={{
                        resolution: (settings.store.defaultResolution as ResolutionPreset) || "1080p",
                        fps: Number(settings.store.defaultFps) || 60,
                        bitrateMbps: Number(settings.store.defaultBitrateMbps) || 8,
                        codec: resolveDefaultCodec(),
                        contentHint: "motion",
                        includeAudio: true,
                    }}
                    isCurrentlySharing={snap.isSharing}
                    onLoadDesktopSources={requestDesktopSources}
                    onLoadLinuxAudioApps={async () => {
                        try {
                            if (Native?.listLinuxAudioApps) {
                                return await Native.listLinuxAudioApps();
                            }
                        } catch (err) {
                            logger.warn("Falha ao listar apps de áudio PipeWire:", err);
                        }
                        return { supported: false, apps: [] };
                    }}
                    onStartShare={async (opts: StreamPublishOptions) => {
                        const currentVc = SelectedChannelStore.getVoiceChannelId();
                        if (!currentVc) throw new Error("Entre em um canal de voz primeiro.");
                        if (!settings.store.roomSecret.trim()) {
                            throw new Error("Configure a senha do grupo nas configurações do plugin CustomStream.");
                        }
                        await connectToVoiceRoom(currentVc);
                        await manager.startScreenShare({
                            ...opts,
                            onStartLinuxAudio: Native?.startLinuxAudioCapture
                                ? (target?: string) => Native.startLinuxAudioCapture(target)
                                : undefined,
                            onStopLinuxAudio: Native?.stopLinuxAudioCapture
                                ? async () => {
                                    await Native.stopLinuxAudioCapture();
                                }
                                : undefined,
                        });
                        notifyNativeBridgeChanged();
                    }}
                    onStopShare={async () => {
                        await manager.stopScreenShare();
                        notifyNativeBridgeChanged();
                    }}
                    onClose={closeGoLiveModal}
                />
            )}
        </>
    );
}

function PanelBarRoot() {
    const ui = useUiState();
    const [, forceViewerUpdate] = React.useReducer(x => x + 1, 0);

    React.useEffect(() => subscribeViewerPrefs(forceViewerUpdate), []);

    return (
        <VoicePanelBar
            manager={manager}
            voiceChannelId={ui.voiceChannelId}
            watchingUserId={getActiveWatchingUserId()}
            onOpenGoLiveModal={openGoLiveModal}
            onWatchUser={uid => {
                setUserWatching(uid, true);
                focusVoiceChannel();
            }}
            onStopWatchingUser={uid => {
                setUserWatching(uid, false);
            }}
            onStopSharing={() => {
                void manager.stopScreenShare().then(() => notifyNativeBridgeChanged());
            }}
            onReconnect={() => {
                if (ui.voiceChannelId) {
                    void connectToVoiceRoom(ui.voiceChannelId).catch(err => {
                        logger.warn("Reconexão falhou:", err);
                    });
                }
            }}
        />
    );
}

let modalContainer: HTMLDivElement | null = null;
let modalReactRoot: { render: (node: React.ReactNode) => void; unmount: () => void } | null = null;
let unsubManager: (() => void) | null = null;

function mountModalRoot() {
    if (modalContainer) return;

    modalContainer = document.createElement("div");
    modalContainer.id = "vencord-custom-stream-modal";
    document.body.appendChild(modalContainer);

    const createRootFn = (ReactDOM as any)?.createRoot ?? findByProps("createRoot")?.createRoot;
    if (typeof createRootFn === "function") {
        modalReactRoot = createRootFn(modalContainer);
        modalReactRoot!.render(React.createElement(ModalRootContainer));
    } else if (typeof (ReactDOM as any)?.render === "function") {
        (ReactDOM as any).render(React.createElement(ModalRootContainer), modalContainer);
    }
}

function unmountModalRoot() {
    if (modalReactRoot) {
        try {
            modalReactRoot.unmount();
        } catch {
            // Ignora
        }
        modalReactRoot = null;
    } else if (modalContainer && typeof (ReactDOM as any)?.unmountComponentAtNode === "function") {
        (ReactDOM as any).unmountComponentAtNode(modalContainer);
    }

    if (modalContainer) {
        modalContainer.remove();
        modalContainer = null;
    }
}

export default definePlugin({
    name: "CustomStream",
    description: "Compartilhamento de tela nativo integrado aos cards de vídeo do Discord via LiveKit próprio.",
    authors: [{ name: "Você", id: 0n }],
    settings,

    patches: [
        // Barra compacta do CustomStream acima do AccountPanel (mesmo patch do SpotifyControls)
        {
            find: "#{intl::USER_PROFILE_ACCOUNT_POPOUT_BUTTON_A11Y_LABEL}",
            replacement: {
                match: /(?<=\i\.jsxs?\)\()(\i),{(?=[^}]*?userTag:\i,occluded:)/,
                replace: "$self.PanelWrapper,{VencordOriginal:$1,",
            },
        },
        // Selo "AO VIVO" ao lado do usuário na lista do canal de voz (mesmo patch do RoleColorEverywhere)
        {
            find: "#{intl::GUEST_NAME_SUFFIX})]",
            replacement: {
                match: /(#{intl::GUEST_NAME_SUFFIX}.{0,50}?"")(\])(?<=guildId:(\i),.+?user:(\i).+?)/,
                replace: "$1,$self.renderVoiceLiveBadge({userId:$4?.id})$2",
            },
        },
    ],

    PanelWrapper({ VencordOriginal, ...props }: { VencordOriginal: React.ComponentType<any>; [key: string]: any }) {
        return (
            <>
                <ErrorBoundary noop>
                    <PanelBarRoot />
                </ErrorBoundary>
                <VencordOriginal {...props} />
            </>
        );
    },

    renderVoiceLiveBadge: ErrorBoundary.wrap(
        ({ userId }: { userId?: string }) => {
            if (!userId) return null;
            return (
                <VoiceLiveBadge
                    manager={manager}
                    userId={userId}
                    onWatchUser={uid => {
                        setUserWatching(uid, true);
                        focusVoiceChannel();
                    }}
                    onOpenSelfPreview={() => {
                        const selfId = UserStore.getCurrentUser()?.id;
                        if (selfId) setUserWatching(selfId, true);
                        focusVoiceChannel();
                    }}
                />
            );
        },
        { noop: true }
    ),

    start() {
        logger.info("CustomStream (NativeVideoBridge) iniciado.");

        installNativeVideoBridge(manager);

        let lastLiveSignature = "";
        unsubManager = manager.subscribe(snap => {
            syncRemoteAudioElements(snap.remoteStreams);

            const activeIds = new Set<string>();
            const selfId = UserStore.getCurrentUser()?.id;
            if (snap.isSharing && selfId) activeIds.add(selfId);
            for (const r of snap.remoteStreams) {
                if (r.hasVideo) activeIds.add(r.participantId);
            }
            pruneInactiveWatchers(activeIds);

            const sig = [
                snap.isSharing ? "self" : "",
                ...snap.remoteStreams.filter(r => r.hasVideo).map(r => r.participantId).sort(),
            ].join(",");

            if (sig !== lastLiveSignature) {
                lastLiveSignature = sig;
                notifyNativeBridgeChanged();
            }
        });

        mountModalRoot();
        syncChannelState();

        FluxDispatcher.subscribe("VOICE_STATE_UPDATES", syncChannelState);
        FluxDispatcher.subscribe("VOICE_CHANNEL_SELECT", syncChannelState);

        document.addEventListener("click", handleDocumentClickCapture, true);
        window.addEventListener("keydown", handleKeyDown);
    },

    stop() {
        logger.info("CustomStream finalizado.");

        document.removeEventListener("click", handleDocumentClickCapture, true);
        window.removeEventListener("keydown", handleKeyDown);

        FluxDispatcher.unsubscribe("VOICE_STATE_UPDATES", syncChannelState);
        FluxDispatcher.unsubscribe("VOICE_CHANNEL_SELECT", syncChannelState);

        unsubManager?.();
        unsubManager = null;

        uninstallNativeVideoBridge();
        void manager.disconnect();
        void Native?.stopLinuxAudioCapture?.();
        void Native?.closeLocalBridge?.();
        unmountModalRoot();
    },
});
