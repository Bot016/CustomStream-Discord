/*
 * CustomStream - Interface React (Overlay arrastável + Player + Seletor de Tela)
 */

import { React } from "@webpack/common";
import { ConnectionState, VideoCodec } from "livekit-client";

import type { DesktopSourceItem } from "./native";
import {
    ContentHintMode,
    CustomStreamManager,
    RemoteScreenStream,
    ResolutionPreset,
    StreamStats,
    StreamStateSnapshot,
} from "./streamManager";

export interface StreamOverlayProps {
    manager: CustomStreamManager;
    voiceChannelId: string | null;
    defaultResolution: ResolutionPreset;
    defaultFps: number;
    defaultBitrateMbps: number;
    defaultCodec: VideoCodec;
    onConnectRoom: () => Promise<void>;
    onRequestDesktopSources: () => Promise<DesktopSourceItem[] | null>;
}

export function StreamOverlay({
    manager,
    voiceChannelId,
    defaultResolution,
    defaultFps,
    defaultBitrateMbps,
    defaultCodec,
    onConnectRoom,
    onRequestDesktopSources,
}: StreamOverlayProps) {
    const [open, setOpen] = React.useState(false);
    const [state, setState] = React.useState<StreamStateSnapshot>(() => manager.getSnapshot());
    const [busy, setBusy] = React.useState(false);
    const [localError, setLocalError] = React.useState<string | null>(null);

    // Configurações de transmissão
    const [resolution, setResolution] = React.useState<ResolutionPreset>(defaultResolution);
    const [fps, setFps] = React.useState<number>(defaultFps);
    const [bitrateMbps, setBitrateMbps] = React.useState<number>(defaultBitrateMbps);
    const [codec, setCodec] = React.useState<VideoCodec>(defaultCodec);
    const [contentHint, setContentHint] = React.useState<ContentHintMode>("motion");
    const [includeAudio, setIncludeAudio] = React.useState<boolean>(true);

    // Seletor de janelas/telas do Electron (Discord Desktop)
    const [desktopSources, setDesktopSources] = React.useState<DesktopSourceItem[] | null>(null);

    // Player remoto
    const [selectedParticipantId, setSelectedParticipantId] = React.useState<string | null>(null);
    const [volume, setVolume] = React.useState<number>(0.8);
    const [muted, setMuted] = React.useState<boolean>(false);
    const [showStats, setShowStats] = React.useState<boolean>(true);
    const [stats, setStats] = React.useState<StreamStats | null>(null);

    // Arrastar janela
    const [pos, setPos] = React.useState({ x: 80, y: 60 });
    const dragRef = React.useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

    const videoContainerRef = React.useRef<HTMLDivElement | null>(null);
    const videoElRef = React.useRef<HTMLVideoElement | null>(null);
    const audioElRef = React.useRef<HTMLAudioElement | null>(null);
    const prevBytesRef = React.useRef({ bytes: 0, timestamp: 0 });

    React.useEffect(() => manager.subscribe(setState), [manager]);

    // Atalho Ctrl+Shift+S para abrir/fechar o painel
    React.useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "s") {
                e.preventDefault();
                setOpen(v => !v);
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, []);

    // Seleciona automaticamente o primeiro stream remoto disponível
    React.useEffect(() => {
        if (state.remoteStreams.length === 0) {
            setSelectedParticipantId(null);
            return;
        }
        if (!selectedParticipantId || !state.remoteStreams.some(s => s.participantId === selectedParticipantId)) {
            setSelectedParticipantId(state.remoteStreams[0].participantId);
        }
    }, [state.remoteStreams, selectedParticipantId]);

    const activeRemoteStream: RemoteScreenStream | null =
        state.remoteStreams.find(s => s.participantId === selectedParticipantId) ?? null;

    // Anexa vídeo remoto (ou prévia local se ninguém mais estiver transmitindo)
    React.useEffect(() => {
        const videoEl = videoElRef.current;
        if (!videoEl) return;

        if (activeRemoteStream?.videoTrack) {
            activeRemoteStream.videoTrack.attach(videoEl);
            return () => {
                activeRemoteStream.videoTrack?.detach(videoEl);
            };
        }

        if (state.localVideoTrack) {
            videoEl.srcObject = new MediaStream([state.localVideoTrack]);
            return () => {
                videoEl.srcObject = null;
            };
        }

        videoEl.srcObject = null;
    }, [activeRemoteStream?.videoTrack, state.localVideoTrack]);

    // Anexa áudio remoto
    React.useEffect(() => {
        const audioEl = audioElRef.current;
        if (!audioEl) return;

        if (activeRemoteStream?.audioTrack) {
            activeRemoteStream.audioTrack.attach(audioEl);
            audioEl.volume = muted ? 0 : volume;
            audioEl.play().catch(() => {});
            return () => {
                activeRemoteStream.audioTrack?.detach(audioEl);
            };
        }
    }, [activeRemoteStream?.audioTrack]);

    React.useEffect(() => {
        if (audioElRef.current) {
            audioElRef.current.volume = muted ? 0 : volume;
        }
    }, [volume, muted]);

    // Polling de estatísticas (1x por segundo enquanto houver vídeo ativo)
    React.useEffect(() => {
        const hasVideo = Boolean(activeRemoteStream?.videoTrack || state.isSharing);
        if (!open || !showStats || !hasVideo) {
            setStats(null);
            return;
        }

        prevBytesRef.current = { bytes: 0, timestamp: 0 };
        const timer = window.setInterval(async () => {
            const s = await manager.getVideoStats(activeRemoteStream?.videoTrack ?? null, prevBytesRef.current);
            setStats(s);
        }, 1000);

        return () => window.clearInterval(timer);
    }, [open, showStats, activeRemoteStream?.videoTrack, state.isSharing, manager]);

    // Drag da janela flutuante
    const onHeaderMouseDown = (e: React.MouseEvent) => {
        if ((e.target as HTMLElement).closest("button")) return;
        dragRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origX: pos.x,
            origY: pos.y,
        };

        const onMouseMove = (ev: MouseEvent) => {
            if (!dragRef.current) return;
            setPos({
                x: Math.max(0, dragRef.current.origX + (ev.clientX - dragRef.current.startX)),
                y: Math.max(0, dragRef.current.origY + (ev.clientY - dragRef.current.startY)),
            });
        };

        const onMouseUp = () => {
            dragRef.current = null;
            window.removeEventListener("mousemove", onMouseMove);
            window.removeEventListener("mouseup", onMouseUp);
        };

        window.addEventListener("mousemove", onMouseMove);
        window.addEventListener("mouseup", onMouseUp);
    };

    const isConnected = state.connectionState === ConnectionState.Connected;
    const isConnecting = state.connectionState === ConnectionState.Connecting;

    const handleConnect = async () => {
        setLocalError(null);
        setBusy(true);
        try {
            await onConnectRoom();
        } catch (err) {
            setLocalError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const handleStartShare = async (desktopSourceId?: string) => {
        setLocalError(null);
        setBusy(true);
        try {
            if (!isConnected) {
                await onConnectRoom();
            }
            await manager.startScreenShare({
                resolution,
                fps,
                bitrateMbps,
                codec,
                contentHint,
                includeAudio,
                desktopSourceId,
            });
            setDesktopSources(null);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // Se getDisplayMedia falhou no Electron (Discord Desktop), abre automaticamente o seletor nativo
            if (!desktopSourceId && /not supported|not allowed|permission/i.test(msg)) {
                const sources = await onRequestDesktopSources();
                if (sources && sources.length > 0) {
                    setDesktopSources(sources);
                    setBusy(false);
                    return;
                }
            }
            setLocalError(msg);
        } finally {
            setBusy(false);
        }
    };

    const handleOpenDesktopPicker = async () => {
        setLocalError(null);
        const sources = await onRequestDesktopSources();
        if (!sources || sources.length === 0) {
            setLocalError("Nenhuma tela encontrada via desktopCapturer (use 'Transmitir Tela' padrão no Vesktop/Web).");
            return;
        }
        setDesktopSources(sources);
    };

    const handleFullscreen = () => {
        const el = videoContainerRef.current;
        if (!el) return;
        if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
        } else {
            el.requestFullscreen().catch(() => {});
        }
    };

    const handlePiP = async () => {
        const video = videoElRef.current;
        if (!video) return;
        try {
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
            } else {
                await video.requestPictureInPicture();
            }
        } catch (err) {
            setLocalError(`PiP indisponível: ${err instanceof Error ? err.message : String(err)}`);
        }
    };

    const badgeCount = state.remoteStreams.length + (state.isSharing ? 1 : 0);

    return (
        <div className="cs-root">
            {/* Botão flutuante discreto no canto inferior esquerdo/direito */}
            <button
                className={`cs-fab ${isConnected ? "cs-fab-connected" : ""} ${state.isSharing ? "cs-fab-live" : ""}`}
                onClick={() => setOpen(v => !v)}
                title="CustomStream (Ctrl+Shift+S)"
            >
                <span className="cs-fab-dot" />
                <span>Stream</span>
                {badgeCount > 0 && <span className="cs-fab-badge">{badgeCount}</span>}
            </button>

            {open && (
                <div className="cs-window" style={{ left: pos.x, top: pos.y }}>
                    {/* Barra de título arrastável */}
                    <div className="cs-header" onMouseDown={onHeaderMouseDown}>
                        <div className="cs-title">
                            <strong>CustomStream</strong>
                            <span className="cs-status">
                                {isConnected
                                    ? `Conectado (${state.participantCount} na sala)`
                                    : isConnecting
                                    ? "Conectando..."
                                    : voiceChannelId
                                    ? "Pronto (no canal de voz)"
                                    : "Entre em um canal de voz"}
                            </span>
                        </div>
                        <div className="cs-header-actions">
                            <button
                                className="cs-btn cs-btn-ghost"
                                onClick={() => setShowStats(v => !v)}
                                title="Mostrar/ocultar estatísticas"
                            >
                                Stats
                            </button>
                            <button className="cs-btn cs-btn-ghost" onClick={() => setOpen(false)} title="Minimizar">
                                —
                            </button>
                        </div>
                    </div>

                    {/* Erro se houver */}
                    {(localError || state.error) && (
                        <div className="cs-error">{localError || state.error}</div>
                    )}

                    {/* Abas quando múltiplos amigos estão transmitindo */}
                    {state.remoteStreams.length > 0 && (
                        <div className="cs-tabs">
                            {state.remoteStreams.map(s => (
                                <button
                                    key={s.participantId}
                                    className={`cs-tab ${s.participantId === selectedParticipantId ? "cs-tab-active" : ""}`}
                                    onClick={() => setSelectedParticipantId(s.participantId)}
                                >
                                    📺 {s.displayName}
                                </button>
                            ))}
                        </div>
                    )}

                    {/* Área de vídeo */}
                    <div className="cs-video-wrap" ref={videoContainerRef}>
                        <video
                            ref={videoElRef}
                            className="cs-video"
                            autoPlay
                            playsInline
                            muted
                        />
                        <audio ref={audioElRef} autoPlay />

                        {!activeRemoteStream?.videoTrack && !state.localVideoTrack && (
                            <div className="cs-empty">
                                {isConnected
                                    ? "Ninguém transmitindo nesta sala ainda."
                                    : "Conecte-se à sala do seu canal de voz para assistir ou transmitir."}
                            </div>
                        )}

                        {showStats && stats && (
                            <div className="cs-stats-pill">
                                {stats.width}x{stats.height} · {stats.fps} fps · {(stats.bitrateKbps / 1000).toFixed(1)} Mbps ·{" "}
                                {stats.codec}
                                {stats.encoder ? ` (${stats.encoder})` : ""}
                                {stats.limitReason && stats.limitReason !== "none" ? ` · limit:${stats.limitReason}` : ""}
                                {stats.transport ? ` · ${stats.transport}` : ""}
                            </div>
                        )}

                        {(activeRemoteStream?.videoTrack || state.localVideoTrack) && (
                            <div className="cs-video-controls">
                                <button className="cs-btn cs-btn-dark" onClick={() => setMuted(m => !m)}>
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
                                    title="Volume do stream"
                                />
                                <div style={{ flex: 1 }} />
                                <button className="cs-btn cs-btn-dark" onClick={handlePiP} title="Picture-in-Picture">
                                    PiP
                                </button>
                                <button className="cs-btn cs-btn-dark" onClick={handleFullscreen} title="Tela cheia">
                                    ⛶
                                </button>
                            </div>
                        )}
                    </div>

                    {/* Seletor nativo de telas/janelas (Discord Desktop) */}
                    {desktopSources && (
                        <div className="cs-picker">
                            <div className="cs-picker-header">
                                <span>Escolha a tela ou janela:</span>
                                <button className="cs-btn cs-btn-ghost" onClick={() => setDesktopSources(null)}>
                                    Cancelar
                                </button>
                            </div>
                            <div className="cs-picker-grid">
                                {desktopSources.map(src => (
                                    <button
                                        key={src.id}
                                        className="cs-source-card"
                                        onClick={() => handleStartShare(src.id)}
                                    >
                                        <img src={src.thumbnail} alt={src.name} />
                                        <span>{src.name}</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* Controles de qualidade e conexão */}
                    <div className="cs-controls">
                        <div className="cs-row">
                            <select
                                className="cs-select"
                                value={resolution}
                                onChange={e => setResolution(e.target.value as ResolutionPreset)}
                                disabled={state.isSharing}
                                title="Resolução"
                            >
                                <option value="720p">720p</option>
                                <option value="1080p">1080p</option>
                                <option value="1440p">1440p</option>
                                <option value="4k">4K</option>
                            </select>

                            <select
                                className="cs-select"
                                value={fps}
                                onChange={e => setFps(Number(e.target.value))}
                                disabled={state.isSharing}
                                title="FPS"
                            >
                                <option value={30}>30 FPS</option>
                                <option value={60}>60 FPS</option>
                            </select>

                            <select
                                className="cs-select"
                                value={bitrateMbps}
                                onChange={e => setBitrateMbps(Number(e.target.value))}
                                disabled={state.isSharing}
                                title="Bitrate máximo"
                            >
                                <option value={4}>4 Mbps</option>
                                <option value={8}>8 Mbps</option>
                                <option value={12}>12 Mbps</option>
                                <option value={16}>16 Mbps</option>
                                <option value={20}>20 Mbps</option>
                            </select>

                            <select
                                className="cs-select"
                                value={codec}
                                onChange={e => setCodec(e.target.value as VideoCodec)}
                                disabled={state.isSharing}
                                title="Codec"
                            >
                                <option value="vp8">VP8 (Mais leve no Linux)</option>
                                <option value="h264">H.264 (GPU Windows/Mac)</option>
                                <option value="vp9">VP9</option>
                                <option value="av1">AV1</option>
                            </select>

                            <select
                                className="cs-select"
                                value={contentHint}
                                onChange={e => setContentHint(e.target.value as ContentHintMode)}
                                disabled={state.isSharing}
                                title="Prioridade"
                            >
                                <option value="motion">Jogo (FPS)</option>
                                <option value="detail">Texto (Nitidez)</option>
                            </select>

                            <label className="cs-check" title="Incluir áudio do sistema/aba">
                                <input
                                    type="checkbox"
                                    checked={includeAudio}
                                    onChange={e => setIncludeAudio(e.target.checked)}
                                    disabled={state.isSharing}
                                />
                                Áudio
                            </label>
                        </div>

                        <div className="cs-row cs-actions">
                            {!isConnected ? (
                                <button
                                    className="cs-btn cs-btn-primary"
                                    disabled={busy || !voiceChannelId}
                                    onClick={handleConnect}
                                >
                                    {busy ? "Conectando..." : "Conectar na Sala"}
                                </button>
                            ) : (
                                <button
                                    className="cs-btn cs-btn-danger"
                                    disabled={busy}
                                    onClick={() => manager.disconnect()}
                                >
                                    Desconectar
                                </button>
                            )}

                            {!state.isSharing ? (
                                <>
                                    <button
                                        className="cs-btn cs-btn-success"
                                        disabled={busy || !voiceChannelId}
                                        onClick={() => handleStartShare()}
                                    >
                                        Transmitir Tela
                                    </button>
                                    <button
                                        className="cs-btn cs-btn-secondary"
                                        disabled={busy || !voiceChannelId}
                                        onClick={handleOpenDesktopPicker}
                                        title="Usar seletor de telas do Electron (Discord Desktop)"
                                    >
                                        Escolher Janela (Desktop)
                                    </button>
                                </>
                            ) : (
                                <button
                                    className="cs-btn cs-btn-danger"
                                    disabled={busy}
                                    onClick={() => manager.stopScreenShare()}
                                >
                                    Parar Transmissão
                                </button>
                            )}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
