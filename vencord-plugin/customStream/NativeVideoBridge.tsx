/*
 * CustomStream - NativeVideoBridge
 *
 * Injeta as transmissões do LiveKit diretamente nos componentes NATIVOS do Discord:
 * - Decora ChannelRTCStore (getMode -> "video", getParticipants/getVideoParticipants -> streamId customizado)
 *   com cache estável para não causar re-renders desnecessários.
 * - Envolve MediaEngineStore.getVideoComponent() para renderizar o vídeo do LiveKit quando
 *   streamId começa com "customstream:", deixando todo o layout (DM, servidor, grade, foco,
 *   tela cheia, popout e PiP) 100% nativo do próprio Discord!
 */

import { Logger } from "@utils/Logger";
import { ChannelRTCStore, MediaEngineStore, React, SelectedChannelStore, UserStore } from "@webpack/common";

import type { CustomStreamManager, RemoteScreenStream, StreamStateSnapshot, StreamStats } from "./streamManager";

const bridgeLogger = new Logger("CustomStreamBridge");
export const CUSTOM_STREAM_PREFIX = "customstream:";

let activeManager: CustomStreamManager | null = null;
let bridgeInstalled = false;
let customVersion = 1;

// Estado global de áudio por streamer remoto (evita duplicar som se o Discord montar 2 <Video>)
interface AudioState {
    volume: number;
    muted: boolean;
    showStats: boolean;
}

const audioPrefs = new Map<string, AudioState>();
const audioElements = new Map<string, { el: HTMLAudioElement; trackId: string }>();
const audioListeners = new Set<() => void>();

function getAudioPref(userId: string): AudioState {
    let pref = audioPrefs.get(userId);
    if (!pref) {
        pref = { volume: 0.85, muted: false, showStats: true };
        audioPrefs.set(userId, pref);
    }
    return pref;
}

function updateAudioPref(userId: string, patch: Partial<AudioState>) {
    const current = getAudioPref(userId);
    const next = { ...current, ...patch };
    audioPrefs.set(userId, next);

    const entry = audioElements.get(userId);
    if (entry) {
        entry.el.volume = next.muted ? 0 : next.volume;
    }
    for (const fn of audioListeners) fn();
}

export function syncRemoteAudioElements(remoteStreams: RemoteScreenStream[]) {
    const activeIds = new Set<string>();

    for (const remote of remoteStreams) {
        if (!remote.audioTrack) continue;
        activeIds.add(remote.participantId);

        const trackId = remote.audioTrack.sid || remote.participantId;
        const existing = audioElements.get(remote.participantId);
        const pref = getAudioPref(remote.participantId);

        if (existing && existing.trackId === trackId) {
            existing.el.volume = pref.muted ? 0 : pref.volume;
            continue;
        }

        if (existing) {
            try {
                existing.el.pause();
                existing.el.srcObject = null;
            } catch {
                // Ignora erro ao limpar áudio anterior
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
        if (!activeIds.has(uid)) {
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

function getLiveUserIdsForChannel(channelId: string): Set<string> {
    const ids = new Set<string>();
    if (!activeManager) return ids;

    const currentVc = SelectedChannelStore.getVoiceChannelId();
    if (!currentVc || currentVc !== channelId) return ids;

    const snap = activeManager.getSnapshot();
    if (snap.isSharing && snap.localVideoTrack) {
        const selfId = UserStore.getCurrentUser()?.id;
        if (selfId) ids.add(selfId);
    }

    for (const remote of snap.remoteStreams) {
        if (remote.videoTrack) {
            ids.add(remote.participantId);
        }
    }

    return ids;
}

// Cache por referência original + versão para manter estabilidade referencial no React/useStateFromStores
let cacheVersion = -1;
let participantObjCache = new WeakMap<object, any>();
let listCache = new WeakMap<object, any[]>();
let videoListCache = new WeakMap<object, any[]>();

function resetCachesIfNeeded() {
    if (cacheVersion !== customVersion) {
        cacheVersion = customVersion;
        participantObjCache = new WeakMap();
        listCache = new WeakMap();
        videoListCache = new WeakMap();
    }
}

function cloneWithProto<T extends object>(obj: T, overrides: Record<string, any>): T {
    const proto = Object.getPrototypeOf(obj);
    return Object.assign(Object.create(proto), obj, overrides);
}

let loggedParticipantShape = false;

function decorateParticipant(p: any, liveIds: Set<string>): any {
    if (!p || typeof p !== "object" || liveIds.size === 0) return p;
    if (p.stream) return p; // Não altera StreamParticipant real do Discord

    const uid = p.user?.id ?? p.id;
    if (typeof uid !== "string" || !liveIds.has(uid)) return p;

    resetCachesIfNeeded();
    const cached = participantObjCache.get(p);
    if (cached) return cached;

    if (!loggedParticipantShape) {
        loggedParticipantShape = true;
        bridgeLogger.info("Decorating UserParticipant keys:", Object.keys(p).join(", "));
    }

    let nextVoiceState = p.voiceState;
    if (nextVoiceState && typeof nextVoiceState === "object") {
        nextVoiceState =
            typeof nextVoiceState.set === "function"
                ? nextVoiceState.set("selfVideo", true)
                : cloneWithProto(nextVoiceState, { selfVideo: true });
    }

    const decorated = cloneWithProto(p, {
        streamId: `${CUSTOM_STREAM_PREFIX}${uid}`,
        userVideo: true,
        localVideoDisabled: false,
        voiceState: nextVoiceState,
    });
    participantObjCache.set(p, decorated);
    return decorated;
}

function decorateParticipantList(list: any[], liveIds: Set<string>): any[] {
    if (!Array.isArray(list) || liveIds.size === 0) return list;

    resetCachesIfNeeded();
    const cached = listCache.get(list);
    if (cached) return cached;

    let changed = false;
    const mapped = list.map(item => {
        const next = decorateParticipant(item, liveIds);
        if (next !== item) changed = true;
        return next;
    });

    const result = changed ? mapped : list;
    listCache.set(list, result);
    return result;
}

function CustomVideoTile({ userId, className, style }: { userId: string; className?: string; style?: React.CSSProperties }) {
    const [state, setState] = React.useState<StreamStateSnapshot | null>(() => activeManager?.getSnapshot() ?? null);
    const [, forceAudioUpdate] = React.useReducer(x => x + 1, 0);
    const [stats, setStats] = React.useState<StreamStats | null>(null);

    const videoRef = React.useRef<HTMLVideoElement | null>(null);
    const prevBytesRef = React.useRef({ bytes: 0, timestamp: 0 });

    React.useEffect(() => {
        bridgeLogger.info("CustomVideoTile mounted for userId:", userId);
        if (!activeManager) return;
        return activeManager.subscribe(setState);
    }, [userId]);

    React.useEffect(() => {
        audioListeners.add(forceAudioUpdate);
        return () => {
            audioListeners.delete(forceAudioUpdate);
        };
    }, []);

    const selfId = UserStore.getCurrentUser()?.id;
    const isSelf = selfId === userId;
    const remote = state?.remoteStreams.find(s => s.participantId === userId) ?? null;
    const localTrack = isSelf ? state?.localVideoTrack ?? null : null;
    const pref = getAudioPref(userId);

    // Anexa vídeo ao elemento <video> dentro do tile nativo do Discord
    React.useEffect(() => {
        const el = videoRef.current;
        if (!el) return;

        if (remote?.videoTrack) {
            remote.videoTrack.attach(el);
            return () => {
                remote.videoTrack?.detach(el);
            };
        }

        if (localTrack) {
            el.srcObject = new MediaStream([localTrack]);
            return () => {
                el.srcObject = null;
            };
        }

        el.srcObject = null;
    }, [remote?.videoTrack, localTrack]);

    // Stats em tempo real
    React.useEffect(() => {
        if (!activeManager || !pref.showStats || (!remote?.videoTrack && !localTrack)) {
            setStats(null);
            return;
        }

        prevBytesRef.current = { bytes: 0, timestamp: 0 };
        const mgr = activeManager;
        const timer = window.setInterval(async () => {
            const s = await mgr.getVideoStats(remote?.videoTrack ?? null, prevBytesRef.current);
            setStats(s);
        }, 1000);

        return () => window.clearInterval(timer);
    }, [pref.showStats, remote?.videoTrack, localTrack]);

    return (
        <div className={`cs-native-video-wrap ${className || ""}`} style={style}>
            <video ref={videoRef} className="cs-native-video" autoPlay playsInline muted />

            <div className="cs-native-badge-top">
                <span className="cs-live-pill">AO VIVO</span>
            </div>

            {pref.showStats && stats && (
                <div className="cs-native-stats">
                    {stats.width}x{stats.height} · {stats.fps} fps · {(stats.bitrateKbps / 1000).toFixed(1)} Mbps ·{" "}
                    {stats.codec}
                    {stats.encoder ? ` (${stats.encoder})` : ""}
                    {stats.limitReason && stats.limitReason !== "none" ? ` · limit:${stats.limitReason}` : ""}
                    {stats.transport ? ` · ${stats.transport}` : ""}
                </div>
            )}

            <div
                className="cs-native-controls"
                onClick={e => e.stopPropagation()}
                onMouseDown={e => e.stopPropagation()}
            >
                {!isSelf && remote?.audioTrack && (
                    <>
                        <button
                            type="button"
                            className="cs-btn cs-btn-dark"
                            onClick={() => updateAudioPref(userId, { muted: !pref.muted })}
                            title="Mutar áudio da tela"
                        >
                            {pref.muted ? "🔇" : "🔊"}
                        </button>
                        <input
                            type="range"
                            min={0}
                            max={1}
                            step={0.05}
                            value={pref.muted ? 0 : pref.volume}
                            onChange={e => updateAudioPref(userId, { muted: false, volume: Number(e.target.value) })}
                            className="cs-volume"
                            title="Volume do áudio da tela"
                        />
                    </>
                )}

                <div style={{ flex: 1 }} />

                <button
                    type="button"
                    className="cs-btn cs-btn-dark"
                    onClick={() => updateAudioPref(userId, { showStats: !pref.showStats })}
                    title="Mostrar/ocultar estatísticas"
                >
                    Stats
                </button>
            </div>
        </div>
    );
}

let currentOriginalVideoComponent: React.ComponentType<any> | null = null;
let cachedWrappedVideoComponent: React.ComponentType<any> | null = null;

// Criado de forma lazy (só após o React do Webpack estar inicializado)
function getWrappedVideoComponent(): React.ComponentType<any> {
    if (!cachedWrappedVideoComponent) {
        cachedWrappedVideoComponent = React.forwardRef(function WrappedDiscordVideoComponent(props: any, ref: any) {
            const streamId = props?.streamId;
            if (typeof streamId === "string" && streamId.startsWith(CUSTOM_STREAM_PREFIX)) {
                const userId = streamId.slice(CUSTOM_STREAM_PREFIX.length);
                return <CustomVideoTile userId={userId} className={props.className} style={props.style} />;
            }

            const Original = currentOriginalVideoComponent;
            return Original ? <Original {...props} ref={ref} /> : null;
        });
    }
    return cachedWrappedVideoComponent;
}

// Referências originais para restaurar no stop()
let origRtcMethods: Record<string, any> | null = null;
let origGetVideoComponent: any = null;
let origMediaEngineGetVideoComponent: any = null;
let patchedMediaEngine: any = null;
let patchedVideoProto: any = null;
let origVideoProtoMethods: Record<string, any> | null = null;

function patchVideoClassPrototype(VideoComp: any) {
    if (!VideoComp || !VideoComp.prototype || typeof VideoComp.prototype.render !== "function") return;
    if (patchedVideoProto === VideoComp.prototype) return;

    const proto = VideoComp.prototype;
    patchedVideoProto = proto;
    origVideoProtoMethods = {
        render: proto.render,
        componentDidMount: proto.componentDidMount,
        componentDidUpdate: proto.componentDidUpdate,
        componentWillUnmount: proto.componentWillUnmount,
    };

    const isCustom = (inst: any) =>
        typeof inst?.props?.streamId === "string" && inst.props.streamId.startsWith(CUSTOM_STREAM_PREFIX);

    proto.render = function () {
        if (isCustom(this)) {
            const userId = this.props.streamId.slice(CUSTOM_STREAM_PREFIX.length);
            return React.createElement(CustomVideoTile, {
                userId,
                className: this.props.className,
                style: this.props.style,
            });
        }
        return origVideoProtoMethods!.render.apply(this, arguments);
    };

    if (typeof origVideoProtoMethods.componentDidMount === "function") {
        proto.componentDidMount = function () {
            if (isCustom(this)) return;
            return origVideoProtoMethods!.componentDidMount.apply(this, arguments);
        };
    }

    if (typeof origVideoProtoMethods.componentDidUpdate === "function") {
        proto.componentDidUpdate = function (prevProps: any) {
            const wasCustom =
                typeof prevProps?.streamId === "string" && prevProps.streamId.startsWith(CUSTOM_STREAM_PREFIX);
            if (isCustom(this) || wasCustom) return;
            return origVideoProtoMethods!.componentDidUpdate.apply(this, arguments);
        };
    }

    if (typeof origVideoProtoMethods.componentWillUnmount === "function") {
        proto.componentWillUnmount = function () {
            if (isCustom(this)) return;
            return origVideoProtoMethods!.componentWillUnmount.apply(this, arguments);
        };
    }

    bridgeLogger.info("Patched DirectVideo.prototype.render:", VideoComp.displayName || VideoComp.name || "VideoComponent");
}

export function notifyNativeBridgeChanged() {
    customVersion += 1;
    try {
        (ChannelRTCStore as any)?.emitChange?.();
    } catch {
        // Ignora caso o store ainda não esteja pronto
    }
}

export function installNativeVideoBridge(manager: CustomStreamManager) {
    activeManager = manager;
    if (bridgeInstalled) {
        notifyNativeBridgeChanged();
        return;
    }

    const rtc = ChannelRTCStore as any;
    const mediaStore = MediaEngineStore as any;

    if (!rtc || !mediaStore) return;

    origRtcMethods = {
        getMode: rtc.getMode,
        getParticipants: rtc.getParticipants,
        getFilteredParticipants: rtc.getFilteredParticipants,
        getVideoParticipants: rtc.getVideoParticipants,
        getParticipant: rtc.getParticipant,
        getSelectedParticipant: rtc.getSelectedParticipant,
        getParticipantsVersion: rtc.getParticipantsVersion,
    };

    rtc.getMode = function (channelId: string) {
        if (getLiveUserIdsForChannel(channelId).size > 0) {
            return "video";
        }
        return origRtcMethods!.getMode.call(this, channelId);
    };

    rtc.getParticipants = function (channelId: string) {
        const res = origRtcMethods!.getParticipants.call(this, channelId);
        return decorateParticipantList(res, getLiveUserIdsForChannel(channelId));
    };

    rtc.getFilteredParticipants = function (channelId: string) {
        const res = origRtcMethods!.getFilteredParticipants.call(this, channelId);
        return decorateParticipantList(res, getLiveUserIdsForChannel(channelId));
    };

    rtc.getVideoParticipants = function (channelId: string) {
        const origVideo: any[] = origRtcMethods!.getVideoParticipants.call(this, channelId) || [];
        const liveIds = getLiveUserIdsForChannel(channelId);
        if (liveIds.size === 0) return origVideo;

        resetCachesIfNeeded();
        const cached = videoListCache.get(origVideo);
        if (cached) return cached;

        const allParticipants: any[] = origRtcMethods!.getParticipants.call(this, channelId) || [];
        const existingIds = new Set(origVideo.map(p => p?.user?.id ?? p?.id));
        const merged = origVideo.map(p => decorateParticipant(p, liveIds));

        for (const p of allParticipants) {
            const uid = p?.user?.id ?? p?.id;
            if (uid && liveIds.has(uid) && !existingIds.has(uid) && !p.stream) {
                merged.push(decorateParticipant(p, liveIds));
            }
        }

        videoListCache.set(origVideo, merged);
        return merged;
    };

    rtc.getParticipant = function (channelId: string, participantId: string) {
        const res = origRtcMethods!.getParticipant.call(this, channelId, participantId);
        return decorateParticipant(res, getLiveUserIdsForChannel(channelId));
    };

    rtc.getSelectedParticipant = function (channelId: string) {
        const res = origRtcMethods!.getSelectedParticipant.call(this, channelId);
        return decorateParticipant(res, getLiveUserIdsForChannel(channelId));
    };

    if (typeof origRtcMethods.getParticipantsVersion === "function") {
        rtc.getParticipantsVersion = function (channelId: string) {
            const base = origRtcMethods!.getParticipantsVersion.call(this, channelId) || 0;
            return getLiveUserIdsForChannel(channelId).size > 0 ? base + customVersion : base;
        };
    }

    // Envolve MediaEngineStore.getVideoComponent() e faz patch no prototype de DirectVideo
    const wrappedComp = getWrappedVideoComponent();
    origGetVideoComponent = mediaStore.getVideoComponent;
    if (typeof origGetVideoComponent === "function") {
        currentOriginalVideoComponent = origGetVideoComponent.call(mediaStore);
        bridgeLogger.info(
            "MediaEngineStore.getVideoComponent:",
            typeof currentOriginalVideoComponent,
            (currentOriginalVideoComponent as any)?.displayName || (currentOriginalVideoComponent as any)?.name || "anon",
            "hasProtoRender:",
            Boolean((currentOriginalVideoComponent as any)?.prototype?.render)
        );
        patchVideoClassPrototype(currentOriginalVideoComponent);
        mediaStore.getVideoComponent = function () {
            const origComp = origGetVideoComponent.call(this);
            if (origComp && origComp !== wrappedComp) {
                currentOriginalVideoComponent = origComp;
                patchVideoClassPrototype(origComp);
            }
            return wrappedComp;
        };
    }

    // Envolve também mediaEngine.getVideoComponent() se existir
    try {
        const engine = mediaStore.getMediaEngine?.();
        if (engine && typeof engine.getVideoComponent === "function") {
            patchedMediaEngine = engine;
            origMediaEngineGetVideoComponent = engine.getVideoComponent;
            const engComp = origMediaEngineGetVideoComponent.call(engine);
            patchVideoClassPrototype(engComp);
            engine.getVideoComponent = function () {
                const origComp = origMediaEngineGetVideoComponent.call(this);
                if (origComp && origComp !== wrappedComp) {
                    currentOriginalVideoComponent = origComp;
                    patchVideoClassPrototype(origComp);
                }
                return wrappedComp;
            };
        }
    } catch {
        // Ignora se getMediaEngine não estiver disponível
    }

    bridgeInstalled = true;
    try {
        mediaStore?.emitChange?.();
    } catch {
        // Ignora
    }
    notifyNativeBridgeChanged();
}

export function uninstallNativeVideoBridge() {
    cleanupAllRemoteAudio();

    if (!bridgeInstalled) {
        activeManager = null;
        return;
    }

    const rtc = ChannelRTCStore as any;
    const mediaStore = MediaEngineStore as any;

    if (rtc && origRtcMethods) {
        for (const [k, fn] of Object.entries(origRtcMethods)) {
            if (fn) rtc[k] = fn;
        }
    }
    origRtcMethods = null;

    if (mediaStore && origGetVideoComponent) {
        mediaStore.getVideoComponent = origGetVideoComponent;
    }
    origGetVideoComponent = null;

    if (patchedMediaEngine && origMediaEngineGetVideoComponent) {
        patchedMediaEngine.getVideoComponent = origMediaEngineGetVideoComponent;
    }
    patchedMediaEngine = null;
    origMediaEngineGetVideoComponent = null;

    if (patchedVideoProto && origVideoProtoMethods) {
        for (const [k, fn] of Object.entries(origVideoProtoMethods)) {
            if (fn) patchedVideoProto[k] = fn;
        }
    }
    patchedVideoProto = null;
    origVideoProtoMethods = null;

    bridgeInstalled = false;
    activeManager = null;

    try {
        rtc?.emitChange?.();
    } catch {
        // Ignora
    }
}
