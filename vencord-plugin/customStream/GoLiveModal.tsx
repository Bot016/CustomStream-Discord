/*
 * CustomStream - Modal de Transmissão (estilo Go Live nativo do Discord)
 */

import { React } from "@webpack/common";
import type { VideoCodec } from "livekit-client";

import type { DesktopSourceItem } from "./native";
import type { ContentHintMode, ResolutionPreset, StreamPublishOptions } from "./streamManager";

export interface GoLiveModalProps {
    initialOptions: Omit<StreamPublishOptions, "desktopSourceId">;
    isCurrentlySharing: boolean;
    onLoadDesktopSources: () => Promise<DesktopSourceItem[] | null>;
    onStartShare: (options: StreamPublishOptions) => Promise<void>;
    onStopShare: () => Promise<void>;
    onClose: () => void;
}

export function GoLiveModal({
    initialOptions,
    isCurrentlySharing,
    onLoadDesktopSources,
    onStartShare,
    onStopShare,
    onClose,
}: GoLiveModalProps) {
    const [sources, setSources] = React.useState<DesktopSourceItem[] | null>(null);
    const [loadingSources, setLoadingSources] = React.useState(true);
    const [selectedSourceId, setSelectedSourceId] = React.useState<string | undefined>(undefined);
    const [tab, setTab] = React.useState<"screens" | "windows">("screens");

    const [resolution, setResolution] = React.useState<ResolutionPreset>(initialOptions.resolution);
    const [fps, setFps] = React.useState<number>(initialOptions.fps);
    const [bitrateMbps, setBitrateMbps] = React.useState<number>(initialOptions.bitrateMbps);
    const [codec, setCodec] = React.useState<VideoCodec>(initialOptions.codec);
    const [contentHint, setContentHint] = React.useState<ContentHintMode>(initialOptions.contentHint);
    const [includeAudio, setIncludeAudio] = React.useState<boolean>(initialOptions.includeAudio);

    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    const loadSources = React.useCallback(async () => {
        setLoadingSources(true);
        try {
            const list = await onLoadDesktopSources();
            setSources(list);
            if (list && list.length > 0) {
                const firstScreen = list.find(s => s.id.startsWith("screen:"));
                setSelectedSourceId(firstScreen?.id ?? list[0].id);
            }
        } catch {
            setSources(null);
        } finally {
            setLoadingSources(false);
        }
    }, [onLoadDesktopSources]);

    React.useEffect(() => {
        void loadSources();
    }, [loadSources]);

    const screenSources = (sources || []).filter(s => s.id.startsWith("screen:"));
    const windowSources = (sources || []).filter(s => !s.id.startsWith("screen:"));
    const visibleSources = tab === "screens" ? screenSources : windowSources;

    const handleGoLive = async (useBrowserPicker = false) => {
        setError(null);
        setBusy(true);
        try {
            await onStartShare({
                resolution,
                fps,
                bitrateMbps,
                codec,
                contentHint,
                includeAudio,
                desktopSourceId: useBrowserPicker ? undefined : selectedSourceId,
            });
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const handleStop = async () => {
        setBusy(true);
        try {
            await onStopShare();
            onClose();
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="cs-modal" onClick={e => e.stopPropagation()}>
            <div className="cs-modal-header">
                <div>
                    <h2 className="cs-modal-title">Compartilhar Tela</h2>
                    <div className="cs-modal-subtitle">CustomStream · Servidor próprio LiveKit</div>
                </div>
                <button className="cs-icon-btn" onClick={onClose} title="Fechar">
                    ✕
                </button>
            </div>

            {error && <div className="cs-error">{error}</div>}

            <div className="cs-modal-body">
                {sources && sources.length > 0 && (
                    <>
                        <div className="cs-modal-tabs">
                            <button
                                className={`cs-modal-tab ${tab === "screens" ? "cs-modal-tab-active" : ""}`}
                                onClick={() => setTab("screens")}
                            >
                                Telas ({screenSources.length})
                            </button>
                            <button
                                className={`cs-modal-tab ${tab === "windows" ? "cs-modal-tab-active" : ""}`}
                                onClick={() => setTab("windows")}
                            >
                                Aplicativos ({windowSources.length})
                            </button>
                            <div style={{ flex: 1 }} />
                            <button className="cs-btn cs-btn-ghost" onClick={() => void loadSources()} disabled={loadingSources}>
                                ↻ Atualizar
                            </button>
                        </div>

                        <div className="cs-source-grid">
                            {visibleSources.map(src => (
                                <button
                                    key={src.id}
                                    className={`cs-source-card ${selectedSourceId === src.id ? "cs-source-selected" : ""}`}
                                    onClick={() => setSelectedSourceId(src.id)}
                                >
                                    <img src={src.thumbnail} alt={src.name} />
                                    <span>{src.name}</span>
                                </button>
                            ))}
                            {visibleSources.length === 0 && (
                                <div className="cs-muted-note">Nenhuma fonte disponível nesta aba.</div>
                            )}
                        </div>
                    </>
                )}

                {loadingSources && !sources && (
                    <div className="cs-muted-note">Carregando telas e janelas disponíveis...</div>
                )}

                <div className="cs-quality-box">
                    <div className="cs-quality-title">Qualidade da Transmissão</div>
                    <div className="cs-quality-grid">
                        <label className="cs-field">
                            <span>Resolução</span>
                            <select
                                className="cs-select"
                                value={resolution}
                                onChange={e => setResolution(e.target.value as ResolutionPreset)}
                            >
                                <option value="720p">720p</option>
                                <option value="1080p">1080p</option>
                                <option value="1440p">1440p</option>
                                <option value="4k">4K</option>
                            </select>
                        </label>

                        <label className="cs-field">
                            <span>Taxa de quadros</span>
                            <select className="cs-select" value={fps} onChange={e => setFps(Number(e.target.value))}>
                                <option value={30}>30 FPS</option>
                                <option value={60}>60 FPS</option>
                            </select>
                        </label>

                        <label className="cs-field">
                            <span>Bitrate máximo</span>
                            <select
                                className="cs-select"
                                value={bitrateMbps}
                                onChange={e => setBitrateMbps(Number(e.target.value))}
                            >
                                <option value={4}>4 Mbps</option>
                                <option value={8}>8 Mbps</option>
                                <option value={12}>12 Mbps</option>
                                <option value={16}>16 Mbps</option>
                                <option value={20}>20 Mbps</option>
                            </select>
                        </label>

                        <label className="cs-field">
                            <span>Codec</span>
                            <select
                                className="cs-select"
                                value={codec}
                                onChange={e => setCodec(e.target.value as VideoCodec)}
                            >
                                <option value="vp8">VP8 (Linux/Universal)</option>
                                <option value="h264">H.264 (GPU Win/Mac)</option>
                                <option value="vp9">VP9</option>
                                <option value="av1">AV1</option>
                            </select>
                        </label>

                        <label className="cs-field">
                            <span>Prioridade</span>
                            <select
                                className="cs-select"
                                value={contentHint}
                                onChange={e => setContentHint(e.target.value as ContentHintMode)}
                            >
                                <option value="motion">Jogo (Movimento)</option>
                                <option value="detail">Texto (Nitidez)</option>
                            </select>
                        </label>

                        <label className="cs-field cs-field-check">
                            <span>Áudio</span>
                            <label className="cs-check">
                                <input
                                    type="checkbox"
                                    checked={includeAudio}
                                    onChange={e => setIncludeAudio(e.target.checked)}
                                />
                                Transmitir som
                            </label>
                        </label>
                    </div>
                </div>
            </div>

            <div className="cs-modal-footer">
                {isCurrentlySharing && (
                    <button className="cs-btn cs-btn-danger" disabled={busy} onClick={handleStop}>
                        Parar Transmissão
                    </button>
                )}
                <div style={{ flex: 1 }} />
                <button className="cs-btn cs-btn-ghost" disabled={busy} onClick={onClose}>
                    Cancelar
                </button>
                <button
                    className="cs-btn cs-btn-secondary"
                    disabled={busy}
                    onClick={() => void handleGoLive(true)}
                    title="Usa o seletor nativo do Wayland/Portal/Navegador (recomendado no Linux Wayland)"
                >
                    Seletor do Sistema
                </button>
                {sources && sources.length > 0 && (
                    <button
                        className="cs-btn cs-btn-primary"
                        disabled={busy || !selectedSourceId}
                        onClick={() => void handleGoLive(false)}
                    >
                        {busy ? "Iniciando..." : "Transmitir"}
                    </button>
                )}
            </div>
        </div>
    );
}
