/*
 * CustomStream - Modal de Transmissão (estilo Go Live nativo do Discord com botões segmentados)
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

const RESOLUTIONS: { label: string; value: ResolutionPreset }[] = [
    { label: "720p", value: "720p" },
    { label: "1080p", value: "1080p" },
    { label: "1440p", value: "1440p" },
    { label: "4K", value: "4k" },
];

const FPS_OPTIONS = [30, 60];
const BITRATE_OPTIONS = [4, 8, 12, 16, 20];
const CODEC_OPTIONS: { label: string; value: VideoCodec }[] = [
    { label: "VP8", value: "vp8" },
    { label: "H.264", value: "h264" },
    { label: "VP9", value: "vp9" },
    { label: "AV1", value: "av1" },
];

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

    React.useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") onClose();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [onClose]);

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
        <div
            className="cs-modal-backdrop"
            onMouseDown={e => {
                if (e.target === e.currentTarget) onClose();
            }}
        >
            <div className="cs-modal" onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
                <div className="cs-modal-header">
                    <div>
                        <h2 className="cs-modal-title">Compartilhar Tela</h2>
                        <div className="cs-modal-subtitle">CustomStream · Servidor próprio LiveKit</div>
                    </div>
                    <button type="button" className="cs-icon-btn" onClick={onClose} title="Fechar">
                        ✕
                    </button>
                </div>

                {error && <div className="cs-error">{error}</div>}

                <div className="cs-modal-body">
                    {sources && sources.length > 0 && (
                        <>
                            <div className="cs-modal-tabs">
                                <button
                                    type="button"
                                    className={`cs-modal-tab ${tab === "screens" ? "cs-modal-tab-active" : ""}`}
                                    onClick={() => setTab("screens")}
                                >
                                    Telas ({screenSources.length})
                                </button>
                                <button
                                    type="button"
                                    className={`cs-modal-tab ${tab === "windows" ? "cs-modal-tab-active" : ""}`}
                                    onClick={() => setTab("windows")}
                                >
                                    Aplicativos ({windowSources.length})
                                </button>
                                <div style={{ flex: 1 }} />
                                <button
                                    type="button"
                                    className="cs-btn cs-btn-ghost"
                                    onClick={() => void loadSources()}
                                    disabled={loadingSources}
                                >
                                    ↻ Atualizar
                                </button>
                            </div>

                            <div className="cs-source-grid">
                                {visibleSources.map(src => (
                                    <button
                                        type="button"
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

                        <div className="cs-pill-row">
                            <div className="cs-pill-group">
                                <span className="cs-pill-label">Resolução</span>
                                <div className="cs-pills">
                                    {RESOLUTIONS.map(r => (
                                        <button
                                            type="button"
                                            key={r.value}
                                            className={`cs-pill ${resolution === r.value ? "cs-pill-active" : ""}`}
                                            onClick={() => setResolution(r.value)}
                                        >
                                            {r.label}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            <div className="cs-pill-group">
                                <span className="cs-pill-label">FPS</span>
                                <div className="cs-pills">
                                    {FPS_OPTIONS.map(f => (
                                        <button
                                            type="button"
                                            key={f}
                                            className={`cs-pill ${fps === f ? "cs-pill-active" : ""}`}
                                            onClick={() => setFps(f)}
                                        >
                                            {f}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        </div>

                        <div className="cs-pill-row">
                            <div className="cs-pill-group">
                                <span className="cs-pill-label">Bitrate (Mbps)</span>
                                <div className="cs-pills">
                                    {BITRATE_OPTIONS.map(b => (
                                        <button
                                            type="button"
                                            key={b}
                                            className={`cs-pill ${bitrateMbps === b ? "cs-pill-active" : ""}`}
                                            onClick={() => setBitrateMbps(b)}
                                        >
                                            {b}M
                                        </button>
                                    ))}
                                </div>
                            </div>

                            <div className="cs-pill-group">
                                <span className="cs-pill-label">Codec</span>
                                <div className="cs-pills">
                                    {CODEC_OPTIONS.map(c => (
                                        <button
                                            type="button"
                                            key={c.value}
                                            className={`cs-pill ${codec === c.value ? "cs-pill-active" : ""}`}
                                            onClick={() => setCodec(c.value)}
                                        >
                                            {c.label}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        </div>

                        <div className="cs-pill-row">
                            <div className="cs-pill-group">
                                <span className="cs-pill-label">Modo</span>
                                <div className="cs-pills">
                                    <button
                                        type="button"
                                        className={`cs-pill ${contentHint === "motion" ? "cs-pill-active" : ""}`}
                                        onClick={() => setContentHint("motion")}
                                    >
                                        Jogo (Fluidez)
                                    </button>
                                    <button
                                        type="button"
                                        className={`cs-pill ${contentHint === "detail" ? "cs-pill-active" : ""}`}
                                        onClick={() => setContentHint("detail")}
                                    >
                                        Texto (Nitidez)
                                    </button>
                                </div>
                            </div>

                            <div className="cs-pill-group">
                                <span className="cs-pill-label">Áudio</span>
                                <label className="cs-check">
                                    <input
                                        type="checkbox"
                                        checked={includeAudio}
                                        onChange={e => setIncludeAudio(e.target.checked)}
                                    />
                                    Transmitir som
                                </label>
                            </div>
                        </div>
                    </div>
                </div>

                <div className="cs-modal-footer">
                    {isCurrentlySharing && (
                        <button type="button" className="cs-btn cs-btn-danger" disabled={busy} onClick={handleStop}>
                            Parar Transmissão
                        </button>
                    )}
                    <div style={{ flex: 1 }} />
                    <button type="button" className="cs-btn cs-btn-ghost" disabled={busy} onClick={onClose}>
                        Cancelar
                    </button>
                    <button
                        type="button"
                        className="cs-btn cs-btn-secondary"
                        disabled={busy}
                        onClick={() => void handleGoLive(true)}
                        title="Usa o seletor nativo do Wayland/Portal/Navegador"
                    >
                        Seletor do Sistema
                    </button>
                    {sources && sources.length > 0 && (
                        <button
                            type="button"
                            className="cs-btn cs-btn-primary"
                            disabled={busy || !selectedSourceId}
                            onClick={() => void handleGoLive(false)}
                        >
                            {busy ? "Iniciando..." : "Transmitir"}
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
}
