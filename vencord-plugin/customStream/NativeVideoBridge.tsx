/*
 * CustomStream - NativeVideoBridge (Performance Edition)
 *
 * - ChannelRTCStore.getMode(channelId) -> "video" quando há stream ativa (grade/foco/PiP nativos do Discord)
 * - Assinatura sob demanda: 0 kbps e 0% GPU/CPU antes de clicar em "Assistir transmissão"
 * - Contador de espectadores (👁 N) em tempo real + troca HD/SD quando Simulcast estiver ativo
 * - Cliques no vídeo passam direto para o Discord (Foco ↔ Grade / botão de participantes)
 */

import { Logger } from "@utils/Logger";
import { ChannelRTCStore, React, ReactDOM, SelectedChannelStore, UserStore } from "@webpack/common";

import type {
    CustomStreamManager,
    RemoteScreenStream,
    StreamStateSnapshot,
    StreamStats,
    ViewerQualityMode,
} from "./streamManager";

const bridgeLogger = new Logger("CustomStreamBridge");
const SNOWFLAKE_RE = /^\d{17,20}$/;

let activeManager: CustomStreamManager | null = null;
let bridgeInstalled = false;
let origGetMode: ((channelId: string) => string) | null = null;

interface ViewerPref {
    watching: boolean;
    volume: number;
    muted: boolean;
    showStats: boolean;
}

const viewerPrefs = new Map<string, ViewerPref>();
const audioElements = new Map<string, { el: HTMLAudioElement; trackId: string }>();
const viewerListeners = new Set<() => void>();

function emitViewerChange() {
    for (const fn of viewerListeners) fn();
}

export function subscribeViewerPrefs(listener: () => void): () => void {
    viewerListeners.add(listener);
    return () => viewerListeners.delete(listener);
}

export function getActiveWatchingUserId(): string | null {
    for (const [uid, pref] of viewerPrefs.entries()) {
        if (pref.watching) return uid;
    }
    return null;
}

export function getViewerPref(userId: string): ViewerPref {
    let pref = viewerPrefs.get(userId);
    if (!pref) {
        pref = { watching: false, volume: 0.85, muted: false, showStats: true };
        viewerPrefs.set(userId, pref);
    }
    return pref;
}

export function setUserWatching(userId: string, watching: boolean) {
    const cur = getViewerPref(userId);
    viewerPrefs.set(userId, { ...cur, watching });

    const selfId = UserStore.getCurrentUser()?.id;
    if (activeManager && userId !== selfId) {
        // Assina ou cancela assinatura no LiveKit sob demanda (0 kbps quando false!)
        activeManager.setParticipantSubscribed(userId, watching);
        syncRemoteAudioElements(activeManager.getSnapshot().remoteStreams);
    }
    emitViewerChange();
}

function updateViewerPref(userId: string, patch: Partial<ViewerPref>) {
    const cur = getViewerPref(userId);
    const next = { ...cur, ...patch };
    viewerPrefs.set(userId, next);
    if (activeManager) {
        syncRemoteAudioElements(activeManager.getSnapshot().remoteStreams);
    }
    emitViewerChange();
}

export function pruneInactiveWatchers(activeUserIds: Set<string>) {
    let changed = false;
    for (const [uid, pref] of Array.from(viewerPrefs.entries())) {
        if (!activeUserIds.has(uid) && pref.watching) {
            viewerPrefs.set(uid, { ...pref, watching: false });
            changed = true;
        }
    }
    if (changed) emitViewerChange();
}

export function resetAllWatching() {
    const selfId = UserStore.getCurrentUser()?.id;
    if (activeManager) {
        for (const [uid, pref] of viewerPrefs.entries()) {
            if (pref.watching && uid !== selfId) {
                activeManager.setParticipantSubscribed(uid, false);
            }
        }
    }
    viewerPrefs.clear();
    cleanupAllRemoteAudio();
    emitViewerChange();
}

export function syncRemoteAudioElements(remoteStreams: RemoteScreenStream[]) {
    const shouldPlayIds = new Set<string>();

    for (const remote of remoteStreams) {
        const pref = getViewerPref(remote.participantId);
        if (!remote.audioTrack || !pref.watching) continue;

        shouldPlayIds.add(remote.participantId);
        const trackId = remote.audioTrack.sid || remote.participantId;
        const existing = audioElements.get(remote.participantId);

        if (existing && existing.trackId === trackId) {
            existing.el.volume = pref.muted ? 0 : pref.volume;
            continue;
        }

        if (existing) {
            try {
                existing.el.pause();
                existing.el.srcObject = null;
            } catch {
                // Ignora
            }
            audioElements.delete(remote.participantId);
        }

        const el = document.createElement("audio");
        el.autoplay = true;
        el.volume = pref.muted ? 0 : pref.volume;
        remote.audioTrack.attach(el);
        el.play().catch(() => {});
        audioElements.set(remote.participantId, { el, trackId });
    }

    for (const [uid, entry] of Array.from(audioElements.entries())) {
        if (!shouldPlayIds.has(uid)) {
            try {
                entry.el.pause();
                entry.el.srcObject = null;
            } catch {
                // Ignora
            }
            audioElements.delete(uid);
        }
    }
}

export function cleanupAllRemoteAudio() {
    for (const entry of audioElements.values()) {
        try {
            entry.el.pause();
            entry.el.srcObject = null;
        } catch {
            // Ignora
        }
    }
    audioElements.clear();
}

function hasLiveStreamInChannel(channelId: string): boolean {
    if (!activeManager) return false;
    const currentVc = SelectedChannelStore.getVoiceChannelId();
    if (!currentVc || currentVc !== channelId) return false;

    const snap = activeManager.getSnapshot();
    if (snap.isSharing && snap.localVideoTrack) return true;
    return snap.remoteStreams.some(r => r.hasVideo);
}

export function notifyNativeBridgeChanged() {
    try {
        (ChannelRTCStore as any)?.emitChange?.();
    } catch {
        // Ignora
    }
}

export function installNativeVideoBridge(manager: CustomStreamManager) {
    activeManager = manager;
    if (bridgeInstalled) {
        notifyNativeBridgeChanged();
        return;
    }

    const rtc = ChannelRTCStore as any;
    if (!rtc || typeof rtc.getMode !== "function") return;

    origGetMode = rtc.getMode;
    rtc.getMode = function (channelId: string) {
        if (hasLiveStreamInChannel(channelId)) {
            return "video";
        }
        return origGetMode!.call(this, channelId);
    };

    bridgeInstalled = true;
    notifyNativeBridgeChanged();
}

export function uninstallNativeVideoBridge() {
    resetAllWatching();

    if (!bridgeInstalled) {
        activeManager = null;
        return;
    }

    const rtc = ChannelRTCStore as any;
    if (rtc && origGetMode) {
        rtc.getMode = origGetMode;
    }
    origGetMode = null;
    bridgeInstalled = false;
    activeManager = null;

    try {
        rtc?.emitChange?.();
    } catch {
        // Ignora
    }
}

// ===== Descoberta dos tiles nativos na grade de vídeo do Discord =====
function extractUserIdFromFiber(el: HTMLElement): string | null {
    const fiberKey = Object.keys(el).find(
        k => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")
    );
    if (!fiberKey) return null;

    let fiber = (el as any)[fiberKey];
    for (let depth = 0; depth < 22 && fiber; depth++) {
        const props = fiber.memoizedProps;
        if (props) {
            const candidates = [
                props.participant?.user?.id,
                props.participant?.id,
                props.user?.id,
                props.userId,
                props.stream?.ownerId,
            ];
            for (const c of candidates) {
                if (typeof c === "string" && SNOWFLAKE_RE.test(c)) {
                    return c;
                }
            }
        }
        fiber = fiber.return;
    }

    return null;
}

function extractUserIdFromDom(el: HTMLElement): string | null {
    const imgs = el.querySelectorAll("img[src]");
    for (const img of Array.from(imgs)) {
        const src = img.getAttribute("src") || "";
        const match = src.match(/\/avatars\/(\d{17,20})\//);
        if (match) return match[1];
    }
    return null;
}

function findNativeVideoTiles(): Map<string, HTMLElement> {
    const map = new Map<string, HTMLElement>();
    const roots = Array.from(
        document.querySelectorAll('[class*="callContainer_"], [class*="videoGridWrapper_"], [class*="pictureInPictureVideo_"]')
    ) as HTMLElement[];

    for (const root of roots) {
        const candidates = Array.from(
            root.querySelectorAll('[class*="tile_"], [class*="tileChild_"], [class*="videoFrame_"]')
        ) as HTMLElement[];

        for (const el of candidates) {
            if (el.closest(".cs-tile-card")) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width < 110 || rect.height < 70) continue;

            const rootRect = root.getBoundingClientRect();
            if (rect.top - rootRect.top < 36 && rect.height < 64) continue;

            const userId = extractUserIdFromFiber(el) || extractUserIdFromDom(el);
            if (!userId) continue;

            const existing = map.get(userId);
            if (!existing) {
                map.set(userId, el);
            } else if (existing.contains(el)) {
                const exRect = existing.getBoundingClientRect();
                if (rect.width >= exRect.width * 0.8 && rect.height >= exRect.height * 0.8) {
                    map.set(userId, el);
                }
            } else {
                const exRect = existing.getBoundingClientRect();
                if (rect.width * rect.height > exRect.width * exRect.height) {
                    map.set(userId, el);
                }
            }
        }
    }

    return map;
}

interface NativeTileCardProps {
    container: HTMLElement;
    manager: CustomStreamManager;
    userId: string;
    displayName: string;
    isSelf: boolean;
    remoteStream: RemoteScreenStream | null;
    localVideoTrack: MediaStreamTrack | null;
    viewers: string[];
    onStopSharing: () => void;
    onOpenSettings: () => void;
}

function NativeTileCard({
    container,
    manager,
    userId,
    displayName,
    isSelf,
    remoteStream,
    localVideoTrack,
    viewers,
    onStopSharing,
    onOpenSettings,
}: NativeTileCardProps) {
    const [, forceUpdate] = React.useReducer(x => x + 1, 0);
    const [stats, setStats] = React.useState<StreamStats | null>(null);
    const [hovered, setHovered] = React.useState(false);
    const [isFocusedTile, setIsFocusedTile] = React.useState(false);
    const cardRef = React.useRef<HTMLDivElement | null>(null);
    const videoRef = React.useRef<HTMLVideoElement | null>(null);
    const prevBytesRef = React.useRef({ bytes: 0, timestamp: 0 });

    React.useEffect(() => {
        viewerListeners.add(forceUpdate);
        return () => {
            viewerListeners.delete(forceUpdate);
        };
    }, []);

    React.useEffect(() => {
        const computed = window.getComputedStyle(container);
        if (computed.position === "static") {
            container.style.position = "relative";
        }

        const onEnter = () => setHovered(true);
        const onLeave = () => setHovered(false);
        container.addEventListener("mouseenter", onEnter);
        container.addEventListener("mouseleave", onLeave);

        const checkLayout = () => {
            const callEl = container.closest('[class*="callContainer_"]') as HTMLElement | null;
            if (!callEl) {
                setIsFocusedTile(false);
                return;
            }
            const cRect = callEl.getBoundingClientRect();
            const tRect = container.getBoundingClientRect();
            const touchesTopOrBottom =
                tRect.height >= cRect.height * 0.72 ||
                tRect.top - cRect.top < 42 ||
                cRect.bottom - tRect.bottom < 72;
            setIsFocusedTile(touchesTopOrBottom);
        };

        checkLayout();
        const ro = new ResizeObserver(checkLayout);
        ro.observe(container);

        return () => {
            container.removeEventListener("mouseenter", onEnter);
            container.removeEventListener("mouseleave", onLeave);
            ro.disconnect();
        };
    }, [container]);

    const pref = getViewerPref(userId);
    const isWatching = pref.watching;
    const qualityMode: ViewerQualityMode = manager.getParticipantVideoQuality(userId);

    // Só anexa o <video> quando o usuário estiver assistindo (0% GPU/CPU antes de clicar "Assistir")
    React.useEffect(() => {
        const el = videoRef.current;
        if (!el || !isWatching) return;

        if (remoteStream?.videoTrack) {
            remoteStream.videoTrack.attach(el);
            el.play().catch(() => {});
            return () => {
                remoteStream.videoTrack?.detach(el);
            };
        }

        if (isSelf && localVideoTrack) {
            el.srcObject = new MediaStream([localVideoTrack]);
            el.play().catch(() => {});
            return () => {
                el.srcObject = null;
            };
        }

        el.srcObject = null;
    }, [container, isWatching, remoteStream?.videoTrack, isSelf, localVideoTrack]);

    React.useEffect(() => {
        if (!isWatching || !pref.showStats) {
            setStats(null);
            return;
        }

        prevBytesRef.current = { bytes: 0, timestamp: 0 };
        const timer = window.setInterval(async () => {
            const s = await manager.getVideoStats(remoteStream?.videoTrack ?? null, prevBytesRef.current);
            setStats(s);
        }, 1000);

        return () => window.clearInterval(timer);
    }, [isWatching, pref.showStats, remoteStream?.videoTrack, manager]);

    const userObj = UserStore.getUser(userId);
    const avatarUrl = userObj?.getAvatarURL?.(undefined, 80, false);

    const handleFullscreen = (e: React.MouseEvent) => {
        e.stopPropagation();
        const target = cardRef.current || videoRef.current;
        if (!target) return;
        if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
        } else {
            target.requestFullscreen().catch(() => {});
        }
    };

    const handlePiP = async (e: React.MouseEvent) => {
        e.stopPropagation();
        const v = videoRef.current;
        if (!v) return;
        try {
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
            } else {
                await v.requestPictureInPicture();
            }
        } catch {
            // Ignora
        }
    };

    const handleToggleQuality = (e: React.MouseEvent) => {
        e.stopPropagation();
        const next: ViewerQualityMode = qualityMode === "high" ? "low" : "high";
        manager.setParticipantVideoQuality(userId, next);
        forceUpdate();
    };

    const card = (
        <div
            ref={cardRef}
            className={`cs-tile-card ${isWatching ? "cs-tile-watching" : "cs-tile-preview"} ${
                isFocusedTile ? "cs-tile-focused" : ""
            } ${hovered ? "cs-tile-hovered" : ""}`}
        >
            {/* Vídeo só é montado quando isWatching === true (0 kbps / 0 GPU em idle) */}
            {isWatching && (
                <video ref={videoRef} className="cs-tile-video" autoPlay playsInline muted />
            )}

            {/* Topo direito: selo AO VIVO + contador de espectadores */}
            <div className="cs-tile-top-right">
                {viewers.length > 0 && (
                    <span className="cs-viewers-pill" title={`Assistindo: ${viewers.join(", ")}`}>
                        👁 {viewers.length}
                    </span>
                )}
                <span className="cs-live-pill">AO VIVO</span>
            </div>

            {/* Estado ANTES de assistir: 0 kbps, botão "Assistir transmissão" estilo Discord */}
            {!isWatching && (
                <div
                    className="cs-watch-prompt"
                    onClick={e => {
                        e.stopPropagation();
                        setUserWatching(userId, true);
                    }}
                >
                    {avatarUrl && <img className="cs-watch-avatar" src={avatarUrl} alt={displayName} />}
                    <div className="cs-watch-caption">
                        {isSelf
                            ? `Você está transmitindo${viewers.length > 0 ? ` · ${viewers.length} assistindo` : ""}`
                            : `${displayName} está ao vivo`}
                    </div>
                    <div className="cs-watch-actions">
                        <button
                            type="button"
                            className="cs-watch-btn"
                            onClick={e => {
                                e.stopPropagation();
                                setUserWatching(userId, true);
                            }}
                        >
                            {isSelf ? "Ver prévia" : "Assistir transmissão"}
                        </button>
                        {isSelf && (
                            <button
                                type="button"
                                className="cs-stop-pill-btn"
                                onClick={e => {
                                    e.stopPropagation();
                                    onStopSharing();
                                }}
                            >
                                Parar
                            </button>
                        )}
                    </div>
                </div>
            )}

            {/* Estado ASSISTINDO */}
            {isWatching && (
                <>
                    {!isSelf && !remoteStream?.videoTrack && (
                        <div className="cs-connecting-stream">
                            {remoteStream?.subError || "Conectando vídeo..."}
                        </div>
                    )}

                    {pref.showStats && stats && (
                        <div className="cs-native-stats">
                            {stats.width}x{stats.height} · {stats.fps} fps · {(stats.bitrateKbps / 1000).toFixed(1)} Mbps ·{" "}
                            {stats.codec}
                            {stats.encoder ? ` (${stats.encoder})` : stats.decoder ? ` (${stats.decoder})` : ""}
                            {stats.limitReason && stats.limitReason !== "none" ? ` · limit:${stats.limitReason}` : ""}
                            {stats.transport ? ` · ${stats.transport}` : ""}
                        </div>
                    )}

                    <div
                        className="cs-native-controls"
                        onClick={e => e.stopPropagation()}
                        onMouseDown={e => e.stopPropagation()}
                    >
                        {!isSelf && remoteStream?.audioTrack && (
                            <>
                                <button
                                    type="button"
                                    className="cs-btn cs-btn-dark"
                                    onClick={() => updateViewerPref(userId, { muted: !pref.muted })}
                                    title="Mutar áudio da transmissão"
                                >
                                    {pref.muted ? "🔇" : "🔊"}
                                </button>
                                <input
                                    type="range"
                                    min={0}
                                    max={1}
                                    step={0.05}
                                    value={pref.muted ? 0 : pref.volume}
                                    onChange={e => updateViewerPref(userId, { muted: false, volume: Number(e.target.value) })}
                                    className="cs-volume"
                                    title="Volume da transmissão"
                                />
                            </>
                        )}

                        {!isSelf && remoteStream?.isSimulcast && (
                            <button
                                type="button"
                                className={`cs-btn ${qualityMode === "high" ? "cs-btn-primary" : "cs-btn-dark"}`}
                                onClick={handleToggleQuality}
                                title="Alternar qualidade recebida (HD original / SD 720p)"
                            >
                                {qualityMode === "high" ? "HD" : "SD 720p"}
                            </button>
                        )}

                        {isSelf && (
                            <>
                                <button type="button" className="cs-btn cs-btn-dark" onClick={onOpenSettings} title="Alterar tela/qualidade">
                                    ⚙️
                                </button>
                                <button type="button" className="cs-btn cs-btn-danger" onClick={onStopSharing}>
                                    Parar
                                </button>
                            </>
                        )}

                        <button
                            type="button"
                            className="cs-btn cs-btn-dark"
                            onClick={() => updateViewerPref(userId, { showStats: !pref.showStats })}
                            title="Mostrar/ocultar estatísticas"
                        >
                            Stats
                        </button>
                        <button type="button" className="cs-btn cs-btn-dark" onClick={e => void handlePiP(e)} title="Picture-in-Picture">
                            PiP
                        </button>
                        <button type="button" className="cs-btn cs-btn-dark" onClick={handleFullscreen} title="Tela cheia">
                            ⛶
                        </button>
                        <button
                            type="button"
                            className="cs-btn cs-btn-dark"
                            onClick={() => setUserWatching(userId, false)}
                            title={isSelf ? "Ocultar prévia" : "Parar de assistir"}
                        >
                            ✕
                        </button>
                    </div>
                </>
            )}

            <div className="cs-tile-name-pill">{displayName}</div>
        </div>
    );

    return ReactDOM.createPortal(card, container);
}

export interface NativeTilePortalHostProps {
    manager: CustomStreamManager;
    voiceChannelId: string | null;
    onStopSharing: () => void;
    onOpenSettings: () => void;
}

export function NativeTilePortalHost({
    manager,
    voiceChannelId,
    onStopSharing,
    onOpenSettings,
}: NativeTilePortalHostProps) {
    const [state, setState] = React.useState<StreamStateSnapshot>(() => manager.getSnapshot());
    const [tiles, setTiles] = React.useState<Map<string, HTMLElement>>(() => new Map());
    const loggedOnceRef = React.useRef(false);

    React.useEffect(() => manager.subscribe(setState), [manager]);

    const hasAnyStream = Boolean(voiceChannelId && (state.isSharing || state.remoteStreams.some(r => r.hasVideo)));

    React.useEffect(() => {
        if (!hasAnyStream) {
            setTiles(new Map());
            loggedOnceRef.current = false;
            return;
        }

        const scan = () => {
            const found = findNativeVideoTiles();
            if (!loggedOnceRef.current && found.size > 0) {
                loggedOnceRef.current = true;
                bridgeLogger.info("Tiles nativos encontrados na call:", Array.from(found.keys()).join(", "));
            }
            setTiles(prev => {
                if (prev.size === found.size) {
                    let same = true;
                    for (const [k, v] of found.entries()) {
                        if (prev.get(k) !== v) {
                            same = false;
                            break;
                        }
                    }
                    if (same) return prev;
                }
                return found;
            });
        };

        let debounceTimer: number | null = null;
        const scheduleScan = () => {
            if (debounceTimer !== null) return;
            debounceTimer = window.setTimeout(() => {
                debounceTimer = null;
                scan();
            }, 250);
        };

        scan();
        const timer = window.setInterval(scan, 1000);
        const observer = new MutationObserver(scheduleScan);
        const targetRoot =
            (document.querySelector('[class*="callContainer_"]') as HTMLElement | null) || document.body;
        observer.observe(targetRoot, { childList: true, subtree: true });

        return () => {
            if (debounceTimer !== null) window.clearTimeout(debounceTimer);
            window.clearInterval(timer);
            observer.disconnect();
        };
    }, [hasAnyStream, state.isSharing, state.remoteStreams.length]);

    if (!hasAnyStream) return null;

    const currentUser = UserStore.getCurrentUser();
    const selfId = currentUser?.id;
    const selfName = currentUser?.globalName || currentUser?.username || "Você";

    const nodes: React.ReactNode[] = [];

    if (state.isSharing && selfId && state.localVideoTrack) {
        const selfTile = tiles.get(selfId);
        if (selfTile) {
            nodes.push(
                <NativeTileCard
                    key={`self-${selfId}`}
                    container={selfTile}
                    manager={manager}
                    userId={selfId}
                    displayName={selfName}
                    isSelf
                    remoteStream={null}
                    localVideoTrack={state.localVideoTrack}
                    viewers={state.viewersByStreamer[selfId] || []}
                    onStopSharing={onStopSharing}
                    onOpenSettings={onOpenSettings}
                />
            );
        }
    }

    for (const remote of state.remoteStreams) {
        if (!remote.hasVideo) continue;
        const tile = tiles.get(remote.participantId);
        if (!tile) continue;

        nodes.push(
            <NativeTileCard
                key={`remote-${remote.participantId}`}
                container={tile}
                manager={manager}
                userId={remote.participantId}
                displayName={remote.displayName}
                isSelf={false}
                remoteStream={remote}
                localVideoTrack={null}
                viewers={state.viewersByStreamer[remote.participantId] || []}
                onStopSharing={onStopSharing}
                onOpenSettings={onOpenSettings}
            />
        );
    }

    return <>{nodes}</>;
}
