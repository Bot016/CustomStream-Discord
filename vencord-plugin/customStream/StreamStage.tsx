/*
 * CustomStream - Player Embutido na Interface da Call do Discord
 *
 * - Quando o usuário está com o canal de voz aberto na tela, monta o player
 *   DIRETAMENTE dentro do container da call ([class*="callContainer_"]) via Portal.
 * - Quando o usuário navega para um canal de texto, encolhe automaticamente para
 *   um mini-player estilo PiP nativo do Discord.
 */

import { React, ReactDOM, UserStore } from "@webpack/common";

import type { CustomStreamManager, RemoteScreenStream, StreamStateSnapshot, StreamStats } from "./streamManager";

export interface StreamStageProps {
    manager: CustomStreamManager;
    voiceChannelId: string | null;
    selectedChannelId: string | null;
    watchingUserId: string | null;
    showSelfPreview: boolean;
    onSelectWatchUser: (userId: string | null) => void;
    onCloseViewer: () => void;
    onOpenGoLiveModal: () => void;
    onStopSharing: () => void;
}

function findCallContainer(): HTMLElement | null {
    return (
        (document.querySelector('[class*="callContainer_"]') as HTMLElement | null) ||
        (document.querySelector('[class*="videoGridWrapper_"]') as HTMLElement | null)
    );
}

export function StreamStage({
    manager,
    voiceChannelId,
    selectedChannelId,
    watchingUserId,
    showSelfPreview,
    onSelectWatchUser,
    onCloseViewer,
    onOpenGoLiveModal,
    onStopSharing,
}: StreamStageProps) {
    const [state, setState] = React.useState<StreamStateSnapshot>(() => manager.getSnapshot());
    const [callContainer, setCallContainer] = React.useState<HTMLElement | null>(null);
    const [volume, setVolume] = React.useState(0.85);
    const [muted, setMuted] = React.useState(false);
    const [showStats, setShowStats] = React.useState(true);
    const [stats, setStats] = React.useState<StreamStats | null>(null);

    const wrapRef = React.useRef<HTMLDivElement | null>(null);
    const videoRef = React.useRef<HTMLVideoElement | null>(null);
    const audioRef = React.useRef<HTMLAudioElement | null>(null);
    const prevBytesRef = React.useRef({ bytes: 0, timestamp: 0 });

    React.useEffect(() => manager.subscribe(setState), [manager]);

    const isViewingVoiceChannel = Boolean(voiceChannelId && selectedChannelId === voiceChannelId);

    // Descobre o container nativo da call do Discord quando o usuário está na tela do canal de voz
    React.useEffect(() => {
        if (!isViewingVoiceChannel) {
            setCallContainer(null);
            return;
        }

        const update = () => setCallContainer(findCallContainer());
        update();

        const observer = new MutationObserver(update);
        observer.observe(document.body, { childList: true, subtree: true });
        return () => observer.disconnect();
    }, [isViewingVoiceChannel]);

    const activeRemote: RemoteScreenStream | null =
        watchingUserId ? state.remoteStreams.find(s => s.participantId === watchingUserId) ?? null : null;

    const showingLocal = Boolean(!activeRemote && showSelfPreview && state.isSharing && state.localVideoTrack);
    const shouldRender = Boolean(activeRemote?.videoTrack || showingLocal);

    // Anexa vídeo remoto ou prévia local
    React.useEffect(() => {
        const videoEl = videoRef.current;
        if (!videoEl || !shouldRender) return;

        if (activeRemote?.videoTrack) {
            activeRemote.videoTrack.attach(videoEl);
            return () => {
                activeRemote.videoTrack?.detach(videoEl);
            };
        }

        if (showingLocal && state.localVideoTrack) {
            videoEl.srcObject = new MediaStream([state.localVideoTrack]);
            return () => {
                videoEl.srcObject = null;
            };
        }
    }, [activeRemote?.videoTrack, showingLocal, state.localVideoTrack, shouldRender]);

    // Anexa áudio remoto
    React.useEffect(() => {
        const audioEl = audioRef.current;
        if (!audioEl || !activeRemote?.audioTrack) return;

        activeRemote.audioTrack.attach(audioEl);
        audioEl.volume = muted ? 0 : volume;
        audioEl.play().catch(() => {});
        return () => {
            activeRemote.audioTrack?.detach(audioEl);
        };
    }, [activeRemote?.audioTrack]);

    React.useEffect(() => {
        if (audioRef.current) {
            audioRef.current.volume = muted ? 0 : volume;
        }
    }, [volume, muted]);

    // Stats em tempo real
    React.useEffect(() => {
        if (!shouldRender || !showStats) {
            setStats(null);
            return;
        }

        prevBytesRef.current = { bytes: 0, timestamp: 0 };
        const timer = window.setInterval(async () => {
            const s = await manager.getVideoStats(activeRemote?.videoTrack ?? null, prevBytesRef.current);
            setStats(s);
        }, 1000);

        return () => window.clearInterval(timer);
    }, [shouldRender, showStats, activeRemote?.videoTrack, manager]);

    if (!shouldRender) return null;

    const currentUser = UserStore.getCurrentUser();
    const streamerUser = activeRemote
        ? UserStore.getUser(activeRemote.participantId)
        : currentUser;
    const streamerName = activeRemote
        ? activeRemote.displayName
        : (currentUser?.globalName || currentUser?.username || "Você");
    const avatarUrl = streamerUser?.getAvatarURL?.(undefined, 32, false);

    const handleFullscreen = () => {
        const el = wrapRef.current;
        if (!el) return;
        if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
        } else {
            el.requestFullscreen().catch(() => {});
        }
    };

    const handlePiP = async () => {
        const v = videoRef.current;
        if (!v) return;
        try {
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
            } else {
                await v.requestPictureInPicture();
            }
        } catch {
            // Ignora se indisponível
        }
    };

    const isEmbedded = Boolean(callContainer && isViewingVoiceChannel);

    // Em chamadas de DM, o callContainer começa pequeno (~240px).
    // Expande suavemente enquanto o vídeo está em foco (igual ao Discord nativo) e restaura ao fechar.
    React.useEffect(() => {
        if (!isEmbedded || !shouldRender || !callContainer) return;

        const rect = callContainer.getBoundingClientRect();
        if (rect.height >= 440) return;

        const prevMinHeight = callContainer.style.minHeight;
        const prevHeight = callContainer.style.height;
        callContainer.style.minHeight = "58vh";
        callContainer.style.height = "58vh";

        return () => {
            callContainer.style.minHeight = prevMinHeight;
            callContainer.style.height = prevHeight;
        };
    }, [isEmbedded, shouldRender, callContainer]);

    const playerNode = (
        <div
            ref={wrapRef}
            className={`cs-stage ${isEmbedded ? "cs-stage-embedded" : "cs-stage-mini"}`}
        >
            {/* Topo estilo Discord Call Stage */}
            <div className="cs-stage-topbar">
                <div className="cs-stage-user">
                    {avatarUrl && <img className="cs-stage-avatar" src={avatarUrl} alt={streamerName} />}
                    <span className="cs-live-pill">AO VIVO</span>
                    <span className="cs-stage-name">{streamerName}</span>
                    {showingLocal && <span className="cs-stage-tag">(Sua transmissão)</span>}
                </div>

                {state.remoteStreams.length > 1 && (
                    <div className="cs-stage-switcher">
                        {state.remoteStreams.map(s => (
                            <button
                                key={s.participantId}
                                className={`cs-stage-tab ${s.participantId === watchingUserId ? "cs-stage-tab-active" : ""}`}
                                onClick={() => onSelectWatchUser(s.participantId)}
                            >
                                {s.displayName}
                            </button>
                        ))}
                    </div>
                )}

                <div className="cs-stage-top-actions">
                    <button
                        className="cs-btn cs-btn-dark"
                        onClick={() => setShowStats(v => !v)}
                        title="Mostrar/ocultar estatísticas"
                    >
                        Stats
                    </button>
                    <button
                        className="cs-btn cs-btn-dark"
                        onClick={onCloseViewer}
                        title="Fechar visualização"
                    >
                        ✕
                    </button>
                </div>
            </div>

            {/* Vídeo principal */}
            <video ref={videoRef} className="cs-stage-video" autoPlay playsInline muted />
            <audio ref={audioRef} autoPlay />

            {/* Pill de estatísticas */}
            {showStats && stats && (
                <div className="cs-stats-pill">
                    {stats.width}x{stats.height} · {stats.fps} fps · {(stats.bitrateKbps / 1000).toFixed(1)} Mbps ·{" "}
                    {stats.codec}
                    {stats.encoder ? ` (${stats.encoder})` : ""}
                    {stats.limitReason && stats.limitReason !== "none" ? ` · limit:${stats.limitReason}` : ""}
                    {stats.transport ? ` · ${stats.transport}` : ""}
                </div>
            )}

            {/* Barra inferior de controles (aparece no hover, estilo Discord) */}
            <div className="cs-stage-controls">
                {activeRemote && (
                    <>
                        <button className="cs-btn cs-btn-dark" onClick={() => setMuted(m => !m)} title="Mutar áudio da stream">
                            {muted ? "🔇" : "🔊"}
                        </button>
                        <input
                            type="range"
                            min={0}
                            max={1}
                            step={0.05}
                            value={muted ? 0 : volume}
                            onChange={e => {
                                setMuted(false);
                                setVolume(Number(e.target.value));
                            }}
                            className="cs-volume"
                            title="Volume da transmissão"
                        />
                    </>
                )}

                <div style={{ flex: 1 }} />

                {showingLocal && (
                    <>
                        <button className="cs-btn cs-btn-secondary" onClick={onOpenGoLiveModal}>
                            Trocar Tela / Qualidade
                        </button>
                        <button className="cs-btn cs-btn-danger" onClick={onStopSharing}>
                            Parar Transmissão
                        </button>
                    </>
                )}

                <button className="cs-btn cs-btn-dark" onClick={() => void handlePiP()} title="Picture-in-Picture">
                    PiP
                </button>
                <button className="cs-btn cs-btn-dark" onClick={handleFullscreen} title="Tela cheia">
                    ⛶
                </button>
            </div>
        </div>
    );

    if (isEmbedded && callContainer) {
        return ReactDOM.createPortal(playerNode, callContainer);
    }

    return playerNode;
}
