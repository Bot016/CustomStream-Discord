/*
 * CustomStream - LiveKit WebRTC Manager (Performance Edition)
 *
 * - Assinatura sob demanda (autoSubscribe: false): 0 kbps até clicar em "Assistir transmissão"
 * - Simulcast opcional (camada principal + 720p30) com troca HD/SD por espectador
 * - Contador de espectadores em tempo real via DataChannel
 * - screenShareEncoding + backupCodec: false + L1T1 para 60 FPS reais e bitrate alto
 * - Stats completos (resolução, FPS, bitrate, codec, encoder/decoder, limitReason, UDP/TCP)
 */

import {
    ConnectionState,
    LocalTrackPublication,
    Participant,
    ParticipantEvent,
    RemoteParticipant,
    RemoteTrack,
    RemoteTrackPublication,
    Room,
    RoomEvent,
    Track,
    VideoCodec,
    VideoPreset,
    VideoQuality,
} from "livekit-client";

export type ResolutionPreset = "720p" | "1080p" | "1440p" | "4k";
export type ContentHintMode = "motion" | "detail";
export type ViewerQualityMode = "high" | "low";

export interface StreamPublishOptions {
    resolution: ResolutionPreset;
    fps: number;
    bitrateMbps: number;
    codec: VideoCodec;
    contentHint: ContentHintMode;
    includeAudio: boolean;
    /** Publica camada extra 720p30 para amigos em internet lenta alternarem HD/SD */
    simulcast?: boolean;
    /** Se informado, usa Electron desktopCapturer com esse sourceId */
    desktopSourceId?: string;
    /** No Linux Wayland/PipeWire: "__ALL__" (todos apps sem Discord) ou nome do app */
    linuxAudioTarget?: string;
    onStartLinuxAudio?: (target?: string) => Promise<{ ok: boolean; deviceLabel?: string; error?: string }>;
    onStopLinuxAudio?: () => Promise<void> | void;
}

export interface RemoteScreenStream {
    participantId: string;
    displayName: string;
    hasVideo: boolean;
    hasAudio: boolean;
    isSubscribed: boolean;
    isSimulcast: boolean;
    videoTrack: RemoteTrack | null;
    audioTrack: RemoteTrack | null;
    subError?: string;
}

export interface StreamStats {
    width: number;
    height: number;
    fps: number;
    bitrateKbps: number;
    codec: string;
    encoder?: string;
    decoder?: string;
    limitReason?: string;
    transport?: string;
}

export interface StreamStateSnapshot {
    connectionState: ConnectionState;
    roomName: string | null;
    isSharing: boolean;
    localVideoTrack: MediaStreamTrack | null;
    remoteStreams: RemoteScreenStream[];
    /** Mapa targetUserId -> nomes dos espectadores assistindo aquela stream */
    viewersByStreamer: Record<string, string[]>;
    participantCount: number;
    error: string | null;
}

type Listener = (state: StreamStateSnapshot) => void;

const RESOLUTION_MAP: Record<ResolutionPreset, { width: number; height: number }> = {
    "720p": { width: 1280, height: 720 },
    "1080p": { width: 1920, height: 1080 },
    "1440p": { width: 2560, height: 1440 },
    "4k": { width: 3840, height: 2160 },
};

const DATA_TOPIC_WATCH = "cs-watch";
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Retorna os codecs de vídeo realmente suportados pelo RTCRtpSender deste cliente
 * (evita tentar publicar H.264 no Discord Oficial do Linux/macOS onde o Electron não inclui H.264 no WebRTC).
 */
export function getSupportedSendCodecs(): Set<VideoCodec> {
    const supported = new Set<VideoCodec>();
    try {
        const caps = RTCRtpSender.getCapabilities?.("video")?.codecs || [];
        for (const c of caps) {
            const mime = (c.mimeType || "").toLowerCase();
            if (mime === "video/h264") supported.add("h264");
            else if (mime === "video/av1") supported.add("av1");
            else if (mime === "video/vp8") supported.add("vp8");
            else if (mime === "video/vp9") supported.add("vp9");
        }
    } catch {
        // Ignora
    }
    return supported;
}

export function pickBestSupportedCodec(preferred: VideoCodec): VideoCodec {
    const supported = getSupportedSendCodecs();
    if (supported.size === 0 || supported.has(preferred)) return preferred;
    for (const fallback of ["av1", "h264", "vp8", "vp9"] as VideoCodec[]) {
        if (supported.has(fallback)) return fallback;
    }
    return preferred;
}

/**
 * Ordena e aplica setCodecPreferences no RTCRtpTransceiver ANTES do createOffer()
 * para garantir que o SDP Offer negocie exatamente o codec escolhido (evita
 * descompasso onde AddTrack pede video/h264 mas o SDP sai em video/VP8).
 */
function applyTransceiverCodecPreference(room: Room, sender: RTCRtpSender, codec: VideoCodec) {
    try {
        const transceivers: RTCRtpTransceiver[] | undefined =
            (room as any)?.engine?.pcManager?.publisher?.getTransceivers?.();
        const transceiver = transceivers?.find(t => t.sender === sender);
        if (!transceiver || typeof transceiver.setCodecPreferences !== "function") {
            console.warn("[CustomStream] setCodecPreferences indisponível para transceiver", {
                codec,
                transceiverCount: transceivers?.length ?? 0,
            });
            return;
        }

        const targetMime = `video/${String(codec).toLowerCase()}`;
        const scoreH264 = (c: any): number => {
            const fmtp = String(c.sdpFmtpLine || "").toLowerCase();
            const pm = fmtp.includes("packetization-mode=1") ? 0 : 1;
            if (fmtp.includes("profile-level-id=42e0")) return 0 + pm;
            if (fmtp.includes("profile-level-id=4200")) return 2 + pm;
            if (fmtp.includes("profile-level-id=4d00")) return 4 + pm;
            return 10 + pm;
        };

        const buildCandidates = (caps: RTCRtpCodec[] | undefined) => {
            if (!caps || caps.length === 0) return [];
            let matching = caps.filter(c => c.mimeType.toLowerCase() === targetMime);
            if (matching.length === 0) return [];
            if (targetMime === "video/h264") {
                matching = [...matching].sort((a, b) => scoreH264(a) - scoreH264(b));
            }
            const rtx = caps.filter(c => c.mimeType.toLowerCase() === "video/rtx");
            const auxMimes = new Set(["video/rtx", "video/red", "video/ulpfec", "video/flexfec-03"]);
            const aux = caps.filter(c => auxMimes.has(c.mimeType.toLowerCase()));
            const rest = caps.filter(c => !matching.includes(c) && !aux.includes(c));
            return [
                { label: "strict+rtx", list: [...matching, ...rtx] },
                { label: "strict-only", list: [...matching] },
                { label: "ordered-all", list: [...matching, ...aux, ...rest] },
            ];
        };

        const senderCaps = RTCRtpSender.getCapabilities?.("video")?.codecs;
        const receiverCaps = RTCRtpReceiver.getCapabilities?.("video")?.codecs;
        const attempts = [
            ...buildCandidates(senderCaps).map(a => ({ ...a, src: "sender" })),
            ...buildCandidates(receiverCaps).map(a => ({ ...a, src: "receiver" })),
        ];

        let lastErr: unknown = null;
        for (const attempt of attempts) {
            try {
                transceiver.setCodecPreferences(attempt.list);
                console.info(
                    `[CustomStream] setCodecPreferences aplicado (${attempt.src}/${attempt.label}) para ${targetMime}:`,
                    attempt.list.slice(0, 4).map(c => `${c.mimeType}${c.sdpFmtpLine ? `(${c.sdpFmtpLine})` : ""}`)
                );
                return;
            } catch (err) {
                lastErr = err;
            }
        }
        if (lastErr) {
            console.warn("[CustomStream] Falha ao aplicar setCodecPreferences:", lastErr);
        }
    } catch (err) {
        console.warn("[CustomStream] Erro inesperado em applyTransceiverCodecPreference:", err);
    }
}

export class CustomStreamManager {
    private room: Room | null = null;
    private listeners = new Set<Listener>();
    private localMediaStream: MediaStream | null = null;
    private extraAudioStream: MediaStream | null = null;
    private stopLinuxAudioCb: (() => Promise<void> | void) | null = null;
    private localPublications: LocalTrackPublication[] = [];
    private localSharingActive = false;
    private shareSessionId = 0;
    private roomName: string | null = null;
    private error: string | null = null;
    // targetStreamerId -> Map<viewerIdentity, viewerDisplayName>
    private watchersMap = new Map<string, Map<string, string>>();
    // Quais streamers remotos o usuário local escolheu assistir (para re-assinar se republicarem)
    private desiredSubscriptions = new Set<string>();
    private qualityByStreamer = new Map<string, ViewerQualityMode>();
    private subErrors = new Map<string, string>();
    // Track SIDs / participantes que já sinalizaram parada via DataChannel (fallback instantâneo se SDP atrasar)
    private endedRemoteTrackSids = new Set<string>();
    private forceStoppedParticipants = new Set<string>();
    private pendingPublishCodec: VideoCodec | null = null;

    public subscribe(listener: Listener): () => void {
        this.listeners.add(listener);
        listener(this.getSnapshot());
        return () => this.listeners.delete(listener);
    }

    private emit() {
        const snapshot = this.getSnapshot();
        for (const listener of this.listeners) {
            listener(snapshot);
        }
    }

    public getSnapshot(): StreamStateSnapshot {
        const remoteStreams: RemoteScreenStream[] = [];

        if (this.room && this.room.state !== ConnectionState.Disconnected) {
            for (const participant of this.room.remoteParticipants.values()) {
                if (this.forceStoppedParticipants.has(participant.identity)) {
                    continue;
                }

                let videoPub: RemoteTrackPublication | null = null;
                let audioPub: RemoteTrackPublication | null = null;

                for (const pub of participant.trackPublications.values()) {
                    if (pub.trackSid && this.endedRemoteTrackSids.has(pub.trackSid)) {
                        continue;
                    }
                    if (pub.source === Track.Source.ScreenShare && pub.kind === Track.Kind.Video) {
                        videoPub = pub;
                    } else if (pub.source === Track.Source.ScreenShareAudio && pub.kind === Track.Kind.Audio) {
                        audioPub = pub;
                    }
                }

                if (videoPub || audioPub) {
                    const trackInfoSimulcast = Boolean((videoPub as any)?.simulcasted);
                    remoteStreams.push({
                        participantId: participant.identity,
                        displayName: participant.name || participant.identity,
                        hasVideo: Boolean(videoPub),
                        hasAudio: Boolean(audioPub),
                        isSubscribed: Boolean(videoPub?.isSubscribed || audioPub?.isSubscribed),
                        isSimulcast: trackInfoSimulcast,
                        videoTrack: videoPub?.track ?? null,
                        audioTrack: audioPub?.track ?? null,
                        subError: this.subErrors.get(participant.identity),
                    });
                }
            }
        }

        const viewersByStreamer: Record<string, string[]> = {};
        for (const [targetId, viewers] of this.watchersMap.entries()) {
            if (viewers.size > 0) {
                viewersByStreamer[targetId] = Array.from(viewers.values());
            }
        }

        const localVideoTrack = this.localSharingActive
            ? (this.localMediaStream?.getVideoTracks()[0] ?? null)
            : null;

        return {
            connectionState: this.room?.state ?? ConnectionState.Disconnected,
            roomName: this.roomName,
            isSharing: Boolean(this.localSharingActive && localVideoTrack && localVideoTrack.readyState === "live"),
            localVideoTrack,
            remoteStreams,
            viewersByStreamer,
            participantCount: this.room ? this.room.remoteParticipants.size + 1 : 0,
            error: this.error,
        };
    }

    public async connect(livekitUrl: string, token: string, roomName: string): Promise<void> {
        await this.disconnect();

        this.error = null;
        this.roomName = roomName;
        this.localSharingActive = false;
        this.watchersMap.clear();
        this.desiredSubscriptions.clear();
        this.qualityByStreamer.clear();
        this.subErrors.clear();
        this.endedRemoteTrackSids.clear();
        this.forceStoppedParticipants.clear();
        this.pendingPublishCodec = null;

        const room = new Room({
            adaptiveStream: false,
            dynacast: false,
            // Usa Dual PeerConnection (/rtc) em vez de Single PC (/rtc/v1) para evitar o bug
            // no livekit-server 1.13 + client 2.25 onde publish H.264 negocia VP8 no SDP e falha
            singlePeerConnection: false,
            stopLocalTrackOnUnpublish: true,
            publishDefaults: {
                simulcast: false,
                backupCodec: false,
            },
        });

        this.room = room;
        this.bindRoomEvents(room);

        try {
            // Assinatura sob demanda: 0 kbps gastos até o usuário clicar em "Assistir transmissão"
            await room.connect(livekitUrl, token, {
                autoSubscribe: false,
            });
            this.emit();
        } catch (err) {
            this.error = err instanceof Error ? err.message : String(err);
            await this.disconnect(false);
            this.emit();
            throw err;
        }
    }

    private broadcastStreamState(sharing: boolean, trackSid?: string) {
        if (!this.room || this.room.state !== ConnectionState.Connected) return;
        try {
            const bytes = textEncoder.encode(
                JSON.stringify({
                    type: "stream-state",
                    sharing,
                    trackSid: trackSid || undefined,
                })
            );
            void this.room.localParticipant.publishData(bytes, {
                reliable: true,
                topic: DATA_TOPIC_WATCH,
            });
        } catch {
            // Ignora falha não-crítica de sinalização via DataChannel
        }
    }

    private bindRoomEvents(room: Room) {
        const refresh = () => this.emit();

        room.on(RoomEvent.ConnectionStateChanged, refresh);
        room.on(RoomEvent.Reconnecting, refresh);
        room.on(RoomEvent.Reconnected, refresh);
        room.on(RoomEvent.ParticipantConnected, refresh);
        room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
            // Remove quem saiu da lista de espectadores
            for (const [targetId, viewers] of this.watchersMap.entries()) {
                if (viewers.delete(p.identity)) {
                    if (viewers.size === 0) this.watchersMap.delete(targetId);
                }
            }
            for (const pub of p.trackPublications.values()) {
                if (pub.trackSid) this.endedRemoteTrackSids.delete(pub.trackSid);
            }
            this.watchersMap.delete(p.identity);
            this.desiredSubscriptions.delete(p.identity);
            this.subErrors.delete(p.identity);
            this.forceStoppedParticipants.delete(p.identity);
            refresh();
        });

        room.on(RoomEvent.TrackPublished, (pub: RemoteTrackPublication, p: RemoteParticipant) => {
            if (pub.source === Track.Source.ScreenShare || pub.source === Track.Source.ScreenShareAudio) {
                console.info(
                    `[CustomStream] TrackPublished: ${p.name || p.identity} (${pub.source}/${pub.trackSid})`
                );
            }
            if (pub.source === Track.Source.ScreenShare) {
                this.forceStoppedParticipants.delete(p.identity);
                if (pub.trackSid) this.endedRemoteTrackSids.delete(pub.trackSid);
            } else if (pub.source === Track.Source.ScreenShareAudio && pub.trackSid) {
                this.endedRemoteTrackSids.delete(pub.trackSid);
            }

            // Se o usuário já estava assistindo esse amigo e ele trocou de tela/republicou, assina automaticamente
            if (
                this.desiredSubscriptions.has(p.identity) &&
                (pub.source === Track.Source.ScreenShare || pub.source === Track.Source.ScreenShareAudio)
            ) {
                pub.setSubscribed(true);
                if (pub.source === Track.Source.ScreenShare) {
                    const q = this.qualityByStreamer.get(p.identity) || "high";
                    pub.setVideoQuality(q === "low" ? VideoQuality.LOW : VideoQuality.HIGH);
                }
            }
            refresh();
        });

        room.on(RoomEvent.TrackUnpublished, (unpublishedPub: RemoteTrackPublication, p: RemoteParticipant) => {
            if (
                unpublishedPub.source === Track.Source.ScreenShare ||
                unpublishedPub.source === Track.Source.ScreenShareAudio
            ) {
                console.info(
                    `[CustomStream] TrackUnpublished: ${p.name || p.identity} (${unpublishedPub.source}/${unpublishedPub.trackSid})`
                );
            }
            if (unpublishedPub.trackSid) {
                this.endedRemoteTrackSids.delete(unpublishedPub.trackSid);
            }
            // Se não sobrou nenhuma track de screen share ativa, limpa espectadores/assinaturas desse streamer
            let hasAny = false;
            for (const pub of p.trackPublications.values()) {
                if (pub.source === Track.Source.ScreenShare && !this.endedRemoteTrackSids.has(pub.trackSid)) {
                    hasAny = true;
                }
            }
            if (!hasAny) {
                this.watchersMap.delete(p.identity);
                this.desiredSubscriptions.delete(p.identity);
                this.subErrors.delete(p.identity);
                this.forceStoppedParticipants.delete(p.identity);
            }
            refresh();
        });

        room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
            this.subErrors.delete(p.identity);
            if (pub.source === Track.Source.ScreenShare && track.kind === Track.Kind.Video) {
                const q = this.qualityByStreamer.get(p.identity) || "high";
                pub.setVideoQuality(q === "low" ? VideoQuality.LOW : VideoQuality.HIGH);
            }
            refresh();
        });

        room.on(RoomEvent.TrackSubscriptionFailed, (_trackSid: string, p: RemoteParticipant, reason?: any) => {
            const msg = reason ? String(reason) : "codec ou conexão incompatível";
            this.subErrors.set(p.identity, `Falha ao conectar vídeo (${msg})`);
            refresh();
        });

        room.on(RoomEvent.TrackUnsubscribed, (_track: RemoteTrack, _pub: RemoteTrackPublication, p: RemoteParticipant) => {
            this.subErrors.delete(p.identity);
            refresh();
        });
        room.on(RoomEvent.TrackMuted, refresh);
        room.on(RoomEvent.TrackUnmuted, refresh);
        room.on(RoomEvent.LocalTrackPublished, refresh);
        room.on(RoomEvent.LocalTrackUnpublished, refresh);

        // Força o codec escolhido no RTCRtpTransceiver ANTES de createOffer() rodar
        room.localParticipant.on(ParticipantEvent.LocalSenderCreated, (sender: RTCRtpSender, track: any) => {
            if (track?.kind === Track.Kind.Video) {
                const codec: VideoCodec | undefined = track?.publishOptions?.videoCodec || this.pendingPublishCodec || undefined;
                if (codec) {
                    applyTransceiverCodecPreference(room, sender, codec);
                }
            }
        });

        room.on(RoomEvent.DataReceived, (payload: Uint8Array, participant?: RemoteParticipant, _kind?: any, topic?: string) => {
            if (topic && topic !== DATA_TOPIC_WATCH) return;
            if (!participant) return;

            try {
                const msg = JSON.parse(textDecoder.decode(payload));
                if (msg?.type === "watch" && typeof msg.targetId === "string") {
                    let set = this.watchersMap.get(msg.targetId);
                    if (msg.watching) {
                        if (!set) {
                            set = new Map();
                            this.watchersMap.set(msg.targetId, set);
                        }
                        set.set(participant.identity, participant.name || participant.identity);
                    } else if (set) {
                        set.delete(participant.identity);
                        if (set.size === 0) this.watchersMap.delete(msg.targetId);
                    }
                    this.emit();
                } else if (msg?.type === "stream-state") {
                    if (msg.sharing === false) {
                        console.info(`[CustomStream] stream-state(stop) recebido de ${participant.name || participant.identity}`);
                        this.forceStoppedParticipants.add(participant.identity);
                        for (const pub of participant.trackPublications.values()) {
                            if (
                                pub.source === Track.Source.ScreenShare ||
                                pub.source === Track.Source.ScreenShareAudio
                            ) {
                                if (pub.trackSid) this.endedRemoteTrackSids.add(pub.trackSid);
                                try {
                                    pub.setSubscribed(false);
                                } catch {
                                    // Ignora
                                }
                            }
                        }
                        this.watchersMap.delete(participant.identity);
                        this.desiredSubscriptions.delete(participant.identity);
                        this.subErrors.delete(participant.identity);
                        this.emit();
                    } else if (msg.sharing === true) {
                        this.forceStoppedParticipants.delete(participant.identity);
                        if (typeof msg.trackSid === "string") {
                            this.endedRemoteTrackSids.delete(msg.trackSid);
                        }
                        this.emit();
                    }
                }
            } catch {
                // Ignora payload inválido
            }
        });

        room.on(RoomEvent.Disconnected, () => {
            this.localSharingActive = false;
            this.watchersMap.clear();
            this.desiredSubscriptions.clear();
            this.subErrors.clear();
            this.endedRemoteTrackSids.clear();
            this.forceStoppedParticipants.clear();
            this.cleanupLocalStream();
            this.emit();
        });
    }

    /**
     * Assina ou cancela a assinatura de vídeo + áudio de um amigo sob demanda (0 kbps quando false).
     * Também notifica quem está transmitindo para atualizar o contador de espectadores.
     */
    public setParticipantSubscribed(participantId: string, subscribed: boolean) {
        this.subErrors.delete(participantId);
        if (subscribed) {
            this.desiredSubscriptions.add(participantId);
        } else {
            this.desiredSubscriptions.delete(participantId);
        }

        if (!this.room || this.room.state !== ConnectionState.Connected) {
            this.emit();
            return;
        }

        for (const p of this.room.remoteParticipants.values()) {
            if (p.identity !== participantId) continue;
            for (const pub of p.trackPublications.values()) {
                if (pub.source === Track.Source.ScreenShare || pub.source === Track.Source.ScreenShareAudio) {
                    pub.setSubscribed(subscribed);
                    if (subscribed && pub.source === Track.Source.ScreenShare) {
                        const q = this.qualityByStreamer.get(participantId) || "high";
                        pub.setVideoQuality(q === "low" ? VideoQuality.LOW : VideoQuality.HIGH);
                    }
                }
            }
        }

        // Notifica o streamer via DataChannel (reliable) para o contador de espectadores
        try {
            const bytes = textEncoder.encode(
                JSON.stringify({
                    type: "watch",
                    targetId: participantId,
                    watching: subscribed,
                })
            );
            void this.room.localParticipant.publishData(bytes, {
                reliable: true,
                topic: DATA_TOPIC_WATCH,
            });
        } catch {
            // Ignora falha não-crítica de sinalização de contador
        }

        this.emit();
    }

    /**
     * Alterna qualidade recebida (HD / SD) quando o streamer ativou Simulcast.
     */
    public setParticipantVideoQuality(participantId: string, quality: ViewerQualityMode) {
        this.qualityByStreamer.set(participantId, quality);
        if (!this.room) return;

        for (const p of this.room.remoteParticipants.values()) {
            if (p.identity !== participantId) continue;
            for (const pub of p.trackPublications.values()) {
                if (pub.source === Track.Source.ScreenShare && pub.kind === Track.Kind.Video) {
                    pub.setVideoQuality(quality === "low" ? VideoQuality.LOW : VideoQuality.HIGH);
                }
            }
        }
        this.emit();
    }

    public getParticipantVideoQuality(participantId: string): ViewerQualityMode {
        return this.qualityByStreamer.get(participantId) || "high";
    }

    public async startScreenShare(options: StreamPublishOptions): Promise<void> {
        if (!this.room || this.room.state !== ConnectionState.Connected) {
            throw new Error("Conecte-se à sala antes de iniciar a transmissão.");
        }

        await this.stopScreenShare();
        const sessionId = ++this.shareSessionId;
        this.error = null;

        const { width, height } = RESOLUTION_MAP[options.resolution];
        let mediaStream: MediaStream;

        try {
            if (options.desktopSourceId) {
                mediaStream = await this.captureViaElectron(options.desktopSourceId, width, height, options.fps, options.includeAudio);
            } else {
                mediaStream = await navigator.mediaDevices.getDisplayMedia({
                    video: {
                        width: { ideal: width },
                        height: { ideal: height },
                        frameRate: { ideal: options.fps, max: options.fps },
                    },
                    audio: options.includeAudio
                        ? {
                              echoCancellation: false,
                              noiseSuppression: false,
                              autoGainControl: false,
                          }
                        : false,
                });
            }
        } catch (err) {
            this.error = `Erro ao capturar tela: ${err instanceof Error ? err.message : String(err)}`;
            this.emit();
            throw err;
        }

        if (sessionId !== this.shareSessionId) {
            for (const t of mediaStream.getTracks()) t.stop();
            return;
        }

        this.localMediaStream = mediaStream;

        const videoTrack = mediaStream.getVideoTracks()[0];
        let audioTrack = mediaStream.getAudioTracks()[0];

        if (!videoTrack) {
            this.cleanupLocalStream();
            throw new Error("Nenhuma trilha de vídeo foi retornada na captura.");
        }

        // No Linux Wayland, getDisplayMedia/desktopCapturer não trazem trilha de áudio.
        // Usa PipeWire virtual loopback (pw-loopback + pw-link, excluindo Discord para evitar eco).
        if (!audioTrack && options.includeAudio && options.onStartLinuxAudio) {
            try {
                const pw = await options.onStartLinuxAudio(options.linuxAudioTarget || "__ALL__");
                if (pw?.ok && pw.deviceLabel) {
                    this.stopLinuxAudioCb = options.onStopLinuxAudio || null;
                    const want = pw.deviceLabel.toLowerCase();
                    let matched: MediaDeviceInfo | undefined;
                    for (let attempt = 0; attempt < 8; attempt++) {
                        const devs = await navigator.mediaDevices.enumerateDevices();
                        matched = devs.find(
                            d => d.kind === "audioinput" && (d.label || "").toLowerCase().includes(want)
                        );
                        if (matched) break;
                        await new Promise(r => window.setTimeout(r, 250));
                    }

                    if (matched) {
                        const extraStream = await navigator.mediaDevices.getUserMedia({
                            audio: {
                                deviceId: { exact: matched.deviceId },
                                echoCancellation: false,
                                noiseSuppression: false,
                                autoGainControl: false,
                                channelCount: 2,
                            },
                            video: false,
                        });
                        this.extraAudioStream = extraStream;
                        audioTrack = extraStream.getAudioTracks()[0];
                        console.info("[CustomStream] Áudio Linux PipeWire capturado:", matched.label);
                    } else {
                        console.warn("[CustomStream] Dispositivo PipeWire não apareceu em enumerateDevices:", pw.deviceLabel);
                        void this.stopLinuxAudioCb?.();
                        this.stopLinuxAudioCb = null;
                    }
                } else if (pw?.error) {
                    console.warn("[CustomStream] Captura de áudio PipeWire indisponível:", pw.error);
                }
            } catch (err) {
                console.warn("[CustomStream] Falha ao capturar áudio Linux PipeWire:", err);
                void this.stopLinuxAudioCb?.();
                this.stopLinuxAudioCb = null;
            }
        }

        if (sessionId !== this.shareSessionId) {
            this.cleanupLocalStream();
            return;
        }

        if ("contentHint" in videoTrack) {
            videoTrack.contentHint = options.contentHint;
        }

        try {
            await videoTrack.applyConstraints({
                frameRate: { ideal: options.fps, max: options.fps },
            });
        } catch {
            // Alguns drivers ignoram applyConstraints em desktopCapturer
        }

        videoTrack.onended = () => {
            void this.stopScreenShare();
        };

        try {
            const maxBitrateBps = Math.round(options.bitrateMbps * 1_000_000);
            const degradationPref =
                options.contentHint === "motion" ? "maintain-framerate" : "maintain-resolution";
            const encoding = {
                maxBitrate: maxBitrateBps,
                maxFramerate: options.fps,
                priority: "high" as const,
            };

            const useSimulcast = Boolean(options.simulcast && options.resolution !== "720p");

            const effectiveCodec = pickBestSupportedCodec(options.codec);
            if (effectiveCodec !== options.codec) {
                console.warn(
                    `[CustomStream] Codec ${options.codec} não suportado por este cliente; usando ${effectiveCodec}.`
                );
            }

            // CRÍTICO no livekit-client: para source === ScreenShare, lê screenShareEncoding (ignora videoEncoding).
            // backupCodec: false impede fallback silencioso em VP8.
            // pendingPublishCodec + LocalSenderCreated aplica setCodecPreferences no transceiver antes do SDP Offer.
            this.pendingPublishCodec = effectiveCodec;
            let videoPub: LocalTrackPublication;
            try {
                videoPub = await this.room.localParticipant.publishTrack(videoTrack, {
                    name: "custom-screen-video",
                    source: Track.Source.ScreenShare,
                    simulcast: useSimulcast,
                    backupCodec: false,
                    videoCodec: effectiveCodec,
                    scalabilityMode: "L1T1",
                    videoEncoding: encoding,
                    screenShareEncoding: encoding,
                    screenShareSimulcastLayers: useSimulcast
                        ? [new VideoPreset(1280, 720, 2_000_000, 30, "medium")]
                        : undefined,
                    degradationPreference: degradationPref,
                });
            } finally {
                this.pendingPublishCodec = null;
            }
            this.localPublications.push(videoPub);

            // Se stopScreenShare foi chamado enquanto publishTrack estava em andamento, desfaz imediatamente
            if (sessionId !== this.shareSessionId) {
                if (videoPub.track) {
                    try {
                        await this.room.localParticipant.unpublishTrack(videoPub.track, true);
                    } catch {
                        // Ignora
                    }
                }
                this.cleanupLocalStream();
                return;
            }

            this.localSharingActive = true;
            this.broadcastStreamState(true, videoPub.trackSid);

            // Em modo single-layer (sem simulcast), reforça parâmetros direto no RTCRtpSender
            if (!useSimulcast) {
                const sender = (videoPub.track as any)?.sender as RTCRtpSender | undefined;
                if (sender && typeof sender.getParameters === "function") {
                    try {
                        const params = sender.getParameters();
                        if (!params.encodings || params.encodings.length === 0) {
                            params.encodings = [{}];
                        }
                        params.encodings[0].maxBitrate = maxBitrateBps;
                        params.encodings[0].maxFramerate = options.fps;
                        params.encodings[0].scaleResolutionDownBy = 1;
                        params.encodings[0].priority = "high";
                        (params.encodings[0] as any).networkPriority = "high";
                        (params.encodings[0] as any).scalabilityMode = "L1T1";
                        params.degradationPreference = degradationPref;
                        await sender.setParameters(params);
                    } catch {
                        // Alguns navegadores restringem parte dos campos; o publishTrack já aplicou o principal
                    }
                }
            }

            if (audioTrack) {
                const audioPub = await this.room.localParticipant.publishTrack(audioTrack, {
                    name: "custom-screen-audio",
                    source: Track.Source.ScreenShareAudio,
                    dtx: false,
                    red: true,
                    forceStereo: true,
                    audioPreset: {
                        maxBitrate: 128_000,
                    },
                });
                if (sessionId !== this.shareSessionId) {
                    if (audioPub.track) {
                        try {
                            await this.room.localParticipant.unpublishTrack(audioPub.track, true);
                        } catch {
                            // Ignora
                        }
                    }
                    await this.stopScreenShare();
                    return;
                }
                this.localPublications.push(audioPub);
            }
        } catch (err) {
            this.error = `Erro ao publicar stream: ${err instanceof Error ? err.message : String(err)}`;
            await this.stopScreenShare();
            throw err;
        }

        this.emit();
    }

    private async captureViaElectron(
        sourceId: string,
        width: number,
        height: number,
        fps: number,
        includeAudio: boolean
    ): Promise<MediaStream> {
        const videoConstraints = {
            mandatory: {
                chromeMediaSource: "desktop",
                chromeMediaSourceId: sourceId,
                maxWidth: width,
                maxHeight: height,
                maxFrameRate: fps,
            },
        };

        if (includeAudio) {
            try {
                return await navigator.mediaDevices.getUserMedia({
                    audio: {
                        mandatory: {
                            chromeMediaSource: "desktop",
                        },
                    } as MediaTrackConstraints,
                    video: videoConstraints as MediaTrackConstraints,
                });
            } catch {
                // Fallback sem áudio
            }
        }

        return navigator.mediaDevices.getUserMedia({
            audio: false,
            video: videoConstraints as MediaTrackConstraints,
        });
    }

    public async stopScreenShare(): Promise<void> {
        this.shareSessionId++;

        // 1) Coleta TODAS as publicações de screen share (inclusive as que sobreviveram a reconexões)
        const tracksToUnpublish = new Set<any>();
        for (const pub of this.localPublications) {
            if (pub.track) tracksToUnpublish.add(pub.track);
        }
        if (this.room?.localParticipant) {
            for (const pub of this.room.localParticipant.trackPublications.values()) {
                if (
                    (pub.source === Track.Source.ScreenShare || pub.source === Track.Source.ScreenShareAudio) &&
                    pub.track
                ) {
                    tracksToUnpublish.add(pub.track);
                }
            }
            const selfId = this.room.localParticipant.identity;
            if (selfId) this.watchersMap.delete(selfId);
        }

        const hadLocalStream = Boolean(this.localSharingActive || this.localMediaStream || tracksToUnpublish.size > 0);

        // 2) Atualiza UI local imediatamente e notifica a sala via DataChannel (fallback instantâneo)
        this.localSharingActive = false;
        this.localPublications = [];
        if (hadLocalStream) {
            this.broadcastStreamState(false);
        }
        this.emit();

        // 3) Despublica no LiveKit ANTES de destruir os MediaStreamTracks crus, em um único lote
        //    (evita corrida entre track.stop() e PC.removeTrack()/SDP renegotiation)
        try {
            if (this.room?.localParticipant && tracksToUnpublish.size > 0) {
                const lp = this.room.localParticipant;
                const list = Array.from(tracksToUnpublish);
                console.info(`[CustomStream] stopScreenShare: despublicando ${list.length} trilha(s)`);
                try {
                    await Promise.race([
                        lp.unpublishTracks(list),
                        new Promise(resolve => window.setTimeout(resolve, 4500)),
                    ]);
                } catch (err) {
                    console.warn("[CustomStream] Falha em unpublishTracks, tentando individualmente:", err);
                    for (const track of list) {
                        try {
                            await Promise.race([
                                lp.unpublishTrack(track, true),
                                new Promise(resolve => window.setTimeout(resolve, 2000)),
                            ]);
                        } catch {
                            // Ignora
                        }
                    }
                }
            }
        } finally {
            this.cleanupLocalStream();
            this.emit();
        }
    }

    private cleanupLocalStream() {
        if (this.localMediaStream) {
            for (const track of this.localMediaStream.getTracks()) {
                track.onended = null;
                track.stop();
            }
            this.localMediaStream = null;
        }
        if (this.extraAudioStream) {
            for (const track of this.extraAudioStream.getTracks()) {
                track.onended = null;
                track.stop();
            }
            this.extraAudioStream = null;
        }
        if (this.stopLinuxAudioCb) {
            const cb = this.stopLinuxAudioCb;
            this.stopLinuxAudioCb = null;
            try {
                void cb();
            } catch {
                // Ignora
            }
        }
    }

    public async disconnect(clearError = true): Promise<void> {
        await this.stopScreenShare();
        this.localSharingActive = false;
        this.watchersMap.clear();
        this.desiredSubscriptions.clear();
        this.qualityByStreamer.clear();
        this.subErrors.clear();
        this.endedRemoteTrackSids.clear();
        this.forceStoppedParticipants.clear();
        this.pendingPublishCodec = null;
        if (this.room) {
            try {
                await this.room.disconnect();
            } catch {
                // Ignora erro no disconnect
            }
            this.room = null;
        }
        this.roomName = null;
        if (clearError) this.error = null;
        this.emit();
    }

    public async getVideoStats(
        remoteTrack: RemoteTrack | null,
        prevBytesRef: { bytes: number; timestamp: number }
    ): Promise<StreamStats | null> {
        try {
            let report: RTCStatsReport | undefined;

            if (remoteTrack) {
                report = await remoteTrack.getRTCStatsReport();
            } else {
                const videoPub = this.localPublications.find(p => p.track?.kind === Track.Kind.Video);
                if (videoPub?.track) {
                    report = await videoPub.track.getRTCStatsReport();
                }
            }

            if (!report) return null;

            let width = 0;
            let height = 0;
            let fps = 0;
            let bytes = 0;
            let timestamp = 0;
            let codecId = "";
            let encoder = "";
            let decoder = "";
            let limitReason = "";
            let transport = "";
            const codecs = new Map<string, string>();
            const localCandidates = new Map<string, any>();
            let selectedPairLocalId = "";

            report.forEach((stat: any) => {
                if (stat.type === "codec" && stat.mimeType) {
                    codecs.set(stat.id, stat.mimeType.replace("video/", ""));
                }
                if (stat.type === "local-candidate") {
                    localCandidates.set(stat.id, stat);
                }
                if (stat.type === "candidate-pair" && (stat.nominated || stat.state === "succeeded")) {
                    if (stat.localCandidateId) selectedPairLocalId = stat.localCandidateId;
                }
                if (
                    (remoteTrack && stat.type === "inbound-rtp" && stat.kind === "video") ||
                    (!remoteTrack && stat.type === "outbound-rtp" && stat.kind === "video")
                ) {
                    width = stat.frameWidth || width;
                    height = stat.frameHeight || height;
                    fps = Math.round(stat.framesPerSecond || 0);
                    bytes = remoteTrack ? stat.bytesReceived || 0 : stat.bytesSent || 0;
                    timestamp = stat.timestamp || Date.now();
                    codecId = stat.codecId || "";
                    if (remoteTrack) {
                        decoder = stat.decoderImplementation || "";
                    } else {
                        encoder = stat.encoderImplementation || "";
                        limitReason = stat.qualityLimitationReason || "";
                    }
                }
            });

            if (selectedPairLocalId) {
                const cand = localCandidates.get(selectedPairLocalId);
                if (cand?.protocol) {
                    transport = `${String(cand.protocol).toUpperCase()}${cand.candidateType ? "/" + cand.candidateType : ""}`;
                }
            }

            let bitrateKbps = 0;
            if (prevBytesRef.timestamp > 0 && timestamp > prevBytesRef.timestamp && bytes >= prevBytesRef.bytes) {
                const deltaBits = (bytes - prevBytesRef.bytes) * 8;
                const deltaSec = (timestamp - prevBytesRef.timestamp) / 1000;
                bitrateKbps = Math.round(deltaBits / deltaSec / 1000);
            }

            prevBytesRef.bytes = bytes;
            prevBytesRef.timestamp = timestamp;

            return {
                width,
                height,
                fps,
                bitrateKbps,
                codec: codecs.get(codecId) || "—",
                encoder: encoder || undefined,
                decoder: decoder || undefined,
                limitReason: limitReason || undefined,
                transport: transport || undefined,
            };
        } catch {
            return null;
        }
    }

    public getActiveParticipantList(): Participant[] {
        if (!this.room) return [];
        return [this.room.localParticipant, ...this.room.remoteParticipants.values()];
    }
}
