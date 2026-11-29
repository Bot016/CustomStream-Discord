/*
 * CustomStream - Componentes nativos integrados ao Discord:
 * 1. VoicePanelBar: barra dedicada acima do AccountPanel (botão Transmitir, espectadores e lista ao vivo)
 * 2. VoiceLiveBadge: selo "AO VIVO" ao lado do usuário na lista do canal de voz
 */

import { React, UserStore } from "@webpack/common";
import { ConnectionState } from "livekit-client";

import type { CustomStreamManager, StreamStateSnapshot } from "./streamManager";

export interface VoicePanelBarProps {
    manager: CustomStreamManager;
    voiceChannelId: string | null;
    watchingUserId: string | null;
    onOpenGoLiveModal: () => void;
    onWatchUser: (userId: string) => void;
    onStopWatchingUser: (userId: string) => void;
    onStopSharing: () => void;
    onReconnect: () => void;
}

export function VoicePanelBar({
    manager,
    voiceChannelId,
    watchingUserId,
    onOpenGoLiveModal,
    onWatchUser,
    onStopWatchingUser,
    onStopSharing,
    onReconnect,
}: VoicePanelBarProps) {
    const [state, setState] = React.useState<StreamStateSnapshot>(() => manager.getSnapshot());

    React.useEffect(() => manager.subscribe(setState), [manager]);

    if (!voiceChannelId) return null;

    const isConnected = state.connectionState === ConnectionState.Connected;
    const isConnecting = state.connectionState === ConnectionState.Connecting;
    const selfId = UserStore.getCurrentUser()?.id;
    const selfViewers = selfId ? state.viewersByStreamer[selfId] || [] : [];
    const liveRemoteStreams = state.remoteStreams.filter(s => s.hasVideo);

    return (
        <div className={`cs-panel-bar ${state.isSharing ? "cs-panel-live" : ""}`}>
            <div className="cs-panel-top">
                <div className="cs-panel-info">
                    <span
                        className={`cs-dot ${
                            state.isSharing
                                ? "cs-dot-live"
                                : isConnected
                                ? "cs-dot-ok"
                                : isConnecting
                                ? "cs-dot-warn"
                                : "cs-dot-off"
                        }`}
                    />
                    <span className="cs-panel-label">
                        {state.isSharing
                            ? selfViewers.length > 0
                                ? `Ao vivo · 👁 ${selfViewers.length}`
                                : "Transmitindo tela"
                            : isConnected
                            ? "CustomStream"
                            : isConnecting
                            ? "Conectando..."
                            : "CustomStream offline"}
                    </span>
                </div>

                <div className="cs-panel-btns">
                    {!isConnected && !isConnecting && (
                        <button type="button" className="cs-mini-btn" onClick={onReconnect} title="Reconectar">
                            ↻
                        </button>
                    )}
                    {state.isSharing ? (
                        <>
                            <button
                                type="button"
                                className="cs-mini-btn"
                                onClick={onOpenGoLiveModal}
                                title="Alterar tela ou qualidade"
                            >
                                ⚙️
                            </button>
                            <button
                                type="button"
                                className="cs-mini-btn cs-mini-danger"
                                onClick={onStopSharing}
                                title="Parar transmissão"
                            >
                                Parar
                            </button>
                        </>
                    ) : (
                        <button
                            type="button"
                            className="cs-mini-btn cs-mini-primary"
                            onClick={onOpenGoLiveModal}
                            title="Transmitir tela via CustomStream (Ctrl+Shift+S)"
                        >
                            Transmitir
                        </button>
                    )}
                </div>
            </div>

            {state.error && <div className="cs-panel-error">{state.error}</div>}

            {liveRemoteStreams.length > 0 && (
                <div className="cs-panel-streams">
                    {liveRemoteStreams.map(s => {
                        const isWatching = watchingUserId === s.participantId;
                        const viewers = state.viewersByStreamer[s.participantId] || [];
                        return (
                            <div
                                key={s.participantId}
                                className={`cs-panel-stream-chip ${isWatching ? "cs-chip-active" : ""}`}
                                onClick={() => onWatchUser(s.participantId)}
                                title={isWatching ? `Assistindo ${s.displayName}` : `Assistir ${s.displayName}`}
                                role="button"
                            >
                                <span className="cs-live-pill">AO VIVO</span>
                                <span className="cs-chip-name">{s.displayName}</span>
                                {viewers.length > 0 && <span className="cs-chip-count">👁 {viewers.length}</span>}
                                {isWatching && (
                                    <button
                                        type="button"
                                        className="cs-chip-close"
                                        onClick={e => {
                                            e.stopPropagation();
                                            onStopWatchingUser(s.participantId);
                                        }}
                                        title="Parar de assistir"
                                    >
                                        ✕
                                    </button>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

export interface VoiceLiveBadgeProps {
    manager: CustomStreamManager;
    userId: string;
    onWatchUser: (userId: string) => void;
    onOpenSelfPreview: () => void;
}

export function VoiceLiveBadge({ manager, userId, onWatchUser, onOpenSelfPreview }: VoiceLiveBadgeProps) {
    const [state, setState] = React.useState<StreamStateSnapshot>(() => manager.getSnapshot());

    React.useEffect(() => manager.subscribe(setState), [manager]);

    const currentUserId = UserStore.getCurrentUser()?.id;
    const isSelfLive = state.isSharing && currentUserId === userId;
    const isRemoteLive = state.remoteStreams.some(s => s.participantId === userId && s.hasVideo);

    if (!isSelfLive && !isRemoteLive) return null;

    return (
        <span
            className="cs-voice-live-badge"
            role="button"
            title={isSelfLive ? "Você está transmitindo (clique para expandir)" : "Assistir transmissão"}
            onClick={e => {
                e.preventDefault();
                e.stopPropagation();
                if (isSelfLive) {
                    onOpenSelfPreview();
                } else {
                    onWatchUser(userId);
                }
            }}
        >
            AO VIVO
        </span>
    );
}
