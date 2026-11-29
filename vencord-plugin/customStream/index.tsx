/*
 * CustomStream - Vencord Userplugin (Integração Nativa no Discord)
 *
 * - Conecta automaticamente na sala do canal de voz atual
 * - Intercepta o botão nativo "Compartilhar sua tela" do Discord (Shift+Clique abre o original)
 * - Exibe barra compacta acima do AccountPanel (canto inferior esquerdo)
 * - Exibe selo "AO VIVO" ao lado do usuário na lista do canal de voz + menu de clique direito
 * - Renderiza o vídeo dentro da própria tela da call (e mini-player PiP ao ir para canais de texto)
 */

import "./styles.css";

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { ScreenshareIcon } from "@components/Icons";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { findByProps } from "@webpack";
import { FluxDispatcher, Menu, React, ReactDOM, SelectedChannelStore, UserStore } from "@webpack/common";
import { ConnectionState, VideoCodec } from "livekit-client";

import { GoLiveModal } from "./GoLiveModal";
import { CustomStreamManager, ResolutionPreset, StreamPublishOptions } from "./streamManager";
import { StreamStage } from "./StreamStage";
import { UserTileStreams } from "./UserTileStream";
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
        description: "Usar o botão nativo 'Compartilhar sua tela' do Discord para abrir o CustomStream (segure Shift+Clique para o original)",
        default: true,
    },
    autoWatchIncoming: {
        type: OptionType.BOOLEAN,
        description: "Abrir automaticamente a stream quando um amigo começar a transmitir na sua call",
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
        description: "Codec de vídeo preferido",
        options: [
            { label: "VP8 (Mais rápido/estável no Linux)", value: "vp8", default: true },
            { label: "H.264 (Melhor GPU no Windows/Mac)", value: "h264" },
            { label: "VP9", value: "vp9" },
            { label: "AV1", value: "av1" },
        ],
    },
});

const manager = new CustomStreamManager();

interface UiState {
    voiceChannelId: string | null;
    selectedChannelId: string | null;
    watchingUserId: string | null;
    showSelfPreview: boolean;
    goLiveModalOpen: boolean;
}

const uiState: UiState = {
    voiceChannelId: null,
    selectedChannelId: null,
    watchingUserId: null,
    showSelfPreview: false,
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
let lastKnownRemoteIds = new Set<string>();

async function connectToVoiceRoom(channelId: string): Promise<void> {
    const snap = manager.getSnapshot();
    const targetRoom = `vc-${channelId}`;

    if (snap.connectionState === ConnectionState.Connected && snap.roomName === targetRoom) {
        return;
    }
    if (connectingChannelId === channelId) {
        return;
    }

    const serverUrl = settings.store.serverUrl.trim();
    const secret = settings.store.roomSecret.trim();
    if (!serverUrl || !secret) {
        return;
    }

    connectingChannelId = channelId;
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

        // Verifica se o usuário ainda está no mesmo canal de voz
        if (SelectedChannelStore.getVoiceChannelId() !== channelId) {
            return;
        }

        await manager.connect(tokenData.livekitUrl, tokenData.token, targetRoom);
    } finally {
        if (connectingChannelId === channelId) {
            connectingChannelId = null;
        }
    }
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

function watchUser(userId: string) {
    uiState.watchingUserId = userId;
    uiState.showSelfPreview = false;
    emitUi();
}

function openSelfPreview() {
    uiState.watchingUserId = null;
    uiState.showSelfPreview = true;
    emitUi();
}

function closeViewer() {
    uiState.watchingUserId = null;
    uiState.showSelfPreview = false;
    emitUi();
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
    const selId = SelectedChannelStore.getChannelId() ?? null;
    const prevVc = uiState.voiceChannelId;

    uiState.voiceChannelId = vcId;
    uiState.selectedChannelId = selId;

    if (prevVc !== vcId) {
        if (!vcId) {
            uiState.watchingUserId = null;
            uiState.showSelfPreview = false;
            lastKnownRemoteIds.clear();
            void manager.disconnect();
        } else {
            uiState.watchingUserId = null;
            uiState.showSelfPreview = false;
            lastKnownRemoteIds.clear();
            void connectToVoiceRoom(vcId).catch(err => {
                logger.warn("Auto-conexão falhou:", err);
            });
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

    // Ignora botões internos do próprio CustomStream
    if (btn.closest(".cs-modal, .cs-stage, .cs-panel-bar, .cs-tile-overlay")) return;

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

function StageRoot() {
    const ui = useUiState();
    const snap = manager.getSnapshot();

    return (
        <>
            <UserTileStreams
                manager={manager}
                voiceChannelId={ui.voiceChannelId}
                selectedChannelId={ui.selectedChannelId}
                watchingUserId={ui.watchingUserId}
                showSelfPreview={ui.showSelfPreview}
                onWatchUser={watchUser}
                onExpandSelf={openSelfPreview}
                onStopSharing={() => {
                    void manager.stopScreenShare();
                    uiState.showSelfPreview = false;
                    emitUi();
                }}
            />

            <StreamStage
                manager={manager}
                voiceChannelId={ui.voiceChannelId}
                selectedChannelId={ui.selectedChannelId}
                watchingUserId={ui.watchingUserId}
                showSelfPreview={ui.showSelfPreview}
                onSelectWatchUser={id => {
                    uiState.watchingUserId = id;
                    emitUi();
                }}
                onCloseViewer={closeViewer}
                onOpenGoLiveModal={openGoLiveModal}
                onStopSharing={() => {
                    void manager.stopScreenShare();
                    uiState.showSelfPreview = false;
                    emitUi();
                }}
            />

            {ui.goLiveModalOpen && (
                <GoLiveModal
                    initialOptions={{
                        resolution: (settings.store.defaultResolution as ResolutionPreset) || "1080p",
                        fps: Number(settings.store.defaultFps) || 60,
                        bitrateMbps: Number(settings.store.defaultBitrateMbps) || 8,
                        codec: (settings.store.defaultCodec as VideoCodec) || "vp8",
                        contentHint: "motion",
                        includeAudio: true,
                    }}
                    isCurrentlySharing={snap.isSharing}
                    onLoadDesktopSources={requestDesktopSources}
                    onStartShare={async (opts: StreamPublishOptions) => {
                        const currentVc = SelectedChannelStore.getVoiceChannelId();
                        if (!currentVc) throw new Error("Entre em um canal de voz primeiro.");
                        if (!settings.store.roomSecret.trim()) {
                            throw new Error("Configure a senha do grupo nas configurações do plugin CustomStream.");
                        }
                        await connectToVoiceRoom(currentVc);
                        await manager.startScreenShare(opts);
                        // Fica no próprio quadradinho do usuário na grade (clique no card para expandir)
                        uiState.showSelfPreview = false;
                        emitUi();
                    }}
                    onStopShare={async () => {
                        await manager.stopScreenShare();
                        uiState.showSelfPreview = false;
                        emitUi();
                    }}
                    onClose={closeGoLiveModal}
                />
            )}
        </>
    );
}

function PanelBarRoot() {
    const ui = useUiState();

    return (
        <VoicePanelBar
            manager={manager}
            voiceChannelId={ui.voiceChannelId}
            watchingUserId={ui.watchingUserId}
            onOpenGoLiveModal={openGoLiveModal}
            onWatchUser={watchUser}
            onStopSharing={() => {
                void manager.stopScreenShare();
                uiState.showSelfPreview = false;
                emitUi();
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

const userContextPatch: NavContextMenuPatchCallback = (children, { user }: { user?: { id: string } }) => {
    if (!user?.id) return;
    const snap = manager.getSnapshot();
    const isRemoteLive = snap.remoteStreams.some(s => s.participantId === user.id);
    if (!isRemoteLive) return;

    children.push(
        <Menu.MenuSeparator />,
        <Menu.MenuItem
            id="custom-stream-watch"
            label="Assistir CustomStream"
            icon={ScreenshareIcon}
            leadingAccessory={{ type: "icon", icon: ScreenshareIcon }}
            action={() => watchUser(user.id)}
        />
    );
};

let stageContainer: HTMLDivElement | null = null;
let stageReactRoot: { render: (node: React.ReactNode) => void; unmount: () => void } | null = null;
let unsubManager: (() => void) | null = null;

function mountStage() {
    if (stageContainer) return;

    stageContainer = document.createElement("div");
    stageContainer.id = "vencord-custom-stream-stage";
    document.body.appendChild(stageContainer);

    const createRootFn = (ReactDOM as any)?.createRoot ?? findByProps("createRoot")?.createRoot;
    if (typeof createRootFn === "function") {
        stageReactRoot = createRootFn(stageContainer);
        stageReactRoot!.render(React.createElement(StageRoot));
    } else if (typeof (ReactDOM as any)?.render === "function") {
        (ReactDOM as any).render(React.createElement(StageRoot), stageContainer);
    }
}

function unmountStage() {
    if (stageReactRoot) {
        try {
            stageReactRoot.unmount();
        } catch {
            // Ignora erro ao desmontar
        }
        stageReactRoot = null;
    } else if (stageContainer && typeof (ReactDOM as any)?.unmountComponentAtNode === "function") {
        (ReactDOM as any).unmountComponentAtNode(stageContainer);
    }

    if (stageContainer) {
        stageContainer.remove();
        stageContainer = null;
    }
}

export default definePlugin({
    name: "CustomStream",
    description: "Compartilhamento de tela integrado à interface do Discord via LiveKit próprio.",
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

    contextMenus: {
        "user-context": userContextPatch,
    },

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
                    onWatchUser={watchUser}
                    onOpenSelfPreview={openSelfPreview}
                />
            );
        },
        { noop: true }
    ),

    start() {
        logger.info("CustomStream (integração nativa) iniciado.");

        unsubManager = manager.subscribe(snap => {
            const currentIds = new Set(snap.remoteStreams.map(s => s.participantId));

            // Se o streamer que estávamos assistindo parou, fecha o viewer
            if (uiState.watchingUserId && !currentIds.has(uiState.watchingUserId)) {
                uiState.watchingUserId = null;
                emitUi();
            }

            // Opcional: abrir automaticamente quando um amigo novo iniciar transmissão
            if (settings.store.autoWatchIncoming && !uiState.watchingUserId) {
                for (const id of currentIds) {
                    if (!lastKnownRemoteIds.has(id)) {
                        uiState.watchingUserId = id;
                        emitUi();
                        break;
                    }
                }
            }

            lastKnownRemoteIds = currentIds;
        });

        mountStage();
        syncChannelState();

        FluxDispatcher.subscribe("VOICE_STATE_UPDATES", syncChannelState);
        FluxDispatcher.subscribe("VOICE_CHANNEL_SELECT", syncChannelState);
        FluxDispatcher.subscribe("CHANNEL_SELECT", syncChannelState);

        document.addEventListener("click", handleDocumentClickCapture, true);
        window.addEventListener("keydown", handleKeyDown);
    },

    stop() {
        logger.info("CustomStream finalizado.");

        document.removeEventListener("click", handleDocumentClickCapture, true);
        window.removeEventListener("keydown", handleKeyDown);

        FluxDispatcher.unsubscribe("VOICE_STATE_UPDATES", syncChannelState);
        FluxDispatcher.unsubscribe("VOICE_CHANNEL_SELECT", syncChannelState);
        FluxDispatcher.unsubscribe("CHANNEL_SELECT", syncChannelState);

        unsubManager?.();
        unsubManager = null;

        void manager.disconnect();
        unmountStage();
    },
});
