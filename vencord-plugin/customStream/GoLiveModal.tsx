/*
 * CustomStream - Modal de Transmissão (Performance Edition)
 *
 * - Presets rápidos de 1 clique (Jogo 1080p60, Texto 1440p30, Econômico 720p30)
 * - Lembra automaticamente a última configuração escolhida
 * - Alerta para a armadilha de 5 FPS em VP9/AV1 no LiveKit+Chromium
 * - Opção de Simulcast (camada extra 720p30 para amigos em internet lenta)
 */

import { React } from "@webpack/common";
import type { VideoCodec } from "livekit-client";

import type { DesktopSourceItem, LinuxAudioAppItem } from "./native";
import {
    type ContentHintMode,
    getSupportedSendCodecs,
    pickBestSupportedCodec,
    type ResolutionPreset,
    type StreamPublishOptions,
} from "./streamManager";

export interface GoLiveModalProps {
    initialOptions: Omit<StreamPublishOptions, "desktopSourceId">;
    isCurrentlySharing: boolean;
    onLoadDesktopSources: () => Promise<DesktopSourceItem[] | null>;
    onLoadLinuxAudioApps?: () => Promise<{ supported: boolean; apps: LinuxAudioAppItem[] }>;
    onStartShare: (options: StreamPublishOptions) => Promise<void>;
    onStopShare: () => Promise<void>;
    onClose: () => void;
}

const STORAGE_KEY = "customStream:lastOptions:v1";

const RESOLUTIONS: { label: string; value: ResolutionPreset }[] = [
    { label: "720p", value: "720p" },
    { label: "1080p", value: "1080p" },
    { label: "1440p", value: "1440p" },
    { label: "4K", value: "4k" },
];

const FPS_OPTIONS = [30, 60];
const BITRATE_OPTIONS = [4, 8, 12, 16, 20];
const CODEC_OPTIONS: { label: string; value: VideoCodec }[] = [
    { label: "AV1", value: "av1" },
    { label: "H.264", value: "h264" },
    { label: "VP8", value: "vp8" },
    { label: "VP9", value: "vp9" },
];

function loadSavedOptions(fallback: Omit<StreamPublishOptions, "desktopSourceId">) {
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (!raw) return fallback;
        const parsed = JSON.parse(raw);
        return {
            resolution: (parsed.resolution || fallback.resolution) as ResolutionPreset,
            fps: Number(parsed.fps || fallback.fps),
            bitrateMbps: Number(parsed.bitrateMbps || fallback.bitrateMbps),
            codec: (parsed.codec || fallback.codec) as VideoCodec,
            contentHint: (parsed.contentHint || fallback.contentHint) as ContentHintMode,
            includeAudio: typeof parsed.includeAudio === "boolean" ? parsed.includeAudio : fallback.includeAudio,
            simulcast: typeof parsed.simulcast === "boolean" ? parsed.simulcast : Boolean(fallback.simulcast),
        };
    } catch {
        return fallback;
    }
}

export function GoLiveModal({
    initialOptions,
    isCurrentlySharing,
    onLoadDesktopSources,
    onLoadLinuxAudioApps,
    onStartShare,
    onStopShare,
    onClose,
}: GoLiveModalProps) {
    const startOpts = React.useMemo(() => loadSavedOptions(initialOptions), [initialOptions]);

    const [sources, setSources] = React.useState<DesktopSourceItem[] | null>(null);
    const [loadingSources, setLoadingSources] = React.useState(true);
    const [selectedSourceId, setSelectedSourceId] = React.useState<string | undefined>(undefined);
    const [tab, setTab] = React.useState<"screens" | "windows">("screens");
    const [linuxAudioApps, setLinuxAudioApps] = React.useState<LinuxAudioAppItem[] | null>(null);
    const [linuxAudioTarget, setLinuxAudioTarget] = React.useState<string>("__ALL__");

    const supportedCodecs = React.useMemo(() => getSupportedSendCodecs(), []);
    const [resolution, setResolution] = React.useState<ResolutionPreset>(startOpts.resolution);
    const [fps, setFps] = React.useState<number>(startOpts.fps);
    const [bitrateMbps, setBitrateMbps] = React.useState<number>(startOpts.bitrateMbps);
    const [codec, setCodec] = React.useState<VideoCodec>(() => pickBestSupportedCodec(startOpts.codec));
    const [contentHint, setContentHint] = React.useState<ContentHintMode>(startOpts.contentHint);
    const [includeAudio, setIncludeAudio] = React.useState<boolean>(startOpts.includeAudio);
    const [simulcast, setSimulcast] = React.useState<boolean>(Boolean(startOpts.simulcast));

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
        if (onLoadLinuxAudioApps) {
            void onLoadLinuxAudioApps()
                .then(res => {
                    if (res?.supported && res.apps.length > 0) {
                        setLinuxAudioApps(res.apps);
                    }
                })
                .catch(() => {});
        }
    }, [loadSources, onLoadLinuxAudioApps]);

    const screenSources = (sources || []).filter(s => s.id.startsWith("screen:"));
    const windowSources = (sources || []).filter(s => !s.id.startsWith("screen:"));
    const visibleSources = tab === "screens" ? screenSources : windowSources;

    const applyPreset = (preset: "game" | "code" | "eco") => {
        const osBestCodec: VideoCodec = initialOptions.codec;
        if (preset === "game") {
            setResolution("1080p");
            setFps(60);
            setBitrateMbps(12);
            setCodec(osBestCodec);
            setContentHint("motion");
        } else if (preset === "code") {
            setResolution("1440p");
            setFps(30);
            setBitrateMbps(8);
            setCodec(osBestCodec);
            setContentHint("detail");
        } else {
            setResolution("720p");
            setFps(30);
            setBitrateMbps(4);
            setCodec(osBestCodec);
            setContentHint("motion");
            setSimulcast(false);
        }
    };

    const handleGoLive = async (useBrowserPicker = false) => {
        setError(null);
        setBusy(true);
        const chosen: StreamPublishOptions = {
            resolution,
            fps,
            bitrateMbps,
            codec,
            contentHint,
            includeAudio,
            simulcast,
            desktopSourceId: useBrowserPicker ? undefined : selectedSourceId,
            linuxAudioTarget: linuxAudioApps ? linuxAudioTarget : undefined,
        };

        try {
            window.localStorage.setItem(
                STORAGE_KEY,
                JSON.stringify({ resolution, fps, bitrateMbps, codec, contentHint, includeAudio, simulcast })
            );
        } catch {
            // Ignora erro de localStorage
        }

        try {
            await onStartShare(chosen);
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

    const isH264Warning = codec === "h264";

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
                        <div className="cs-presets-header">
                            <span className="cs-quality-title">Perfis Rápidos</span>
                            <div className="cs-preset-btns">
                                <button type="button" className="cs-preset-btn" onClick={() => applyPreset("game")}>
                                    🎮 Jogo 1080p60
                                </button>
                                <button type="button" className="cs-preset-btn" onClick={() => applyPreset("code")}>
                                    📝 Texto 1440p30
                                </button>
                                <button type="button" className="cs-preset-btn" onClick={() => applyPreset("eco")}>
                                    📶 Econômico 720p30
                                </button>
                            </div>
                        </div>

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
                                    {CODEC_OPTIONS.map(c => {
                                        const isSupported = supportedCodecs.size === 0 || supportedCodecs.has(c.value);
                                        return (
                                            <button
                                                type="button"
                                                key={c.value}
                                                disabled={!isSupported}
                                                title={
                                                    isSupported
                                                        ? c.label
                                                        : `${c.label} não é suportado pelo WebRTC deste cliente (use AV1 ou Vesktop)`
                                                }
                                                className={`cs-pill ${codec === c.value ? "cs-pill-active" : ""}`}
                                                style={!isSupported ? { opacity: 0.4, cursor: "not-allowed" } : undefined}
                                                onClick={() => isSupported && setCodec(c.value)}
                                            >
                                                {c.label}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>
                        </div>

                        {isH264Warning && (
                            <div className="cs-warn-box">
                                ℹ️ <strong>H.264</strong> só abre em quem usa Windows ou Vesktop (Discord oficial do Linux/Mac não decodifica H.264 no WebRTC). Para compatibilidade com todos, use <strong>AV1</strong>.
                            </div>
                        )}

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
                                <span className="cs-pill-label">Opções</span>
                                <label className="cs-check" title="No Windows captura o som do sistema; no Linux Wayland usa PipeWire excluindo o Discord (sem eco)">
                                    <input
                                        type="checkbox"
                                        checked={includeAudio}
                                        onChange={e => setIncludeAudio(e.target.checked)}
                                    />
                                    Som do sistema{linuxAudioApps ? " (PipeWire)" : ""}
                                </label>
                                {includeAudio && linuxAudioApps && linuxAudioApps.length > 0 && (
                                    <select
                                        value={linuxAudioTarget}
                                        onChange={e => setLinuxAudioTarget(e.target.value)}
                                        style={{
                                            marginTop: 4,
                                            padding: "4px 8px",
                                            borderRadius: 6,
                                            border: "1px solid rgba(255,255,255,0.14)",
                                            background: "rgba(0,0,0,0.35)",
                                            color: "#f2f3f5",
                                            fontSize: 12,
                                            maxWidth: 260,
                                        }}
                                        title="Escolha de qual app capturar o som no Linux PipeWire"
                                    >
                                        {linuxAudioApps.map(a => (
                                            <option key={a.key} value={a.key} style={{ background: "#1e1f22", color: "#f2f3f5" }}>
                                                {a.label}
                                            </option>
                                        ))}
                                    </select>
                                )}
                                {resolution !== "720p" && (
                                    <label className="cs-check" title="Envia também uma camada 720p30 leve para amigos em internet lenta alternarem HD/SD">
                                        <input
                                            type="checkbox"
                                            checked={simulcast}
                                            onChange={e => setSimulcast(e.target.checked)}
                                        />
                                        Camada 720p extra (Simulcast)
                                    </label>
                                )}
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
