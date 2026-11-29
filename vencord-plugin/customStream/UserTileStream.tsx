/*
 * CustomStream - Renderiza a transmissão diretamente no usuário na call:
 * - Em canais de voz de servidor (tiles grandes): vídeo ao vivo dentro do quadradinho do usuário.
 * - Em chamadas de DM (bolinhas/avatares): anel vermelho + selo "AO VIVO" clicável direto na bolinha.
 */

import { React, ReactDOM, UserStore } from "@webpack/common";

import type { CustomStreamManager, RemoteScreenStream, StreamStateSnapshot } from "./streamManager";

export interface UserTileStreamsProps {
    manager: CustomStreamManager;
    voiceChannelId: string | null;
    selectedChannelId: string | null;
    watchingUserId: string | null;
    showSelfPreview: boolean;
    onWatchUser: (userId: string) => void;
    onExpandSelf: () => void;
    onStopSharing: () => void;
}

interface MatchedUserTarget {
    el: HTMLElement;
    isCompactAvatar: boolean;
}

const SNOWFLAKE_RE = /^\d{17,20}$/;

function extractUserIdFromFiber(el: HTMLElement): string | null {
    const fiberKey = Object.keys(el).find(
        k => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")
    );
    if (!fiberKey) return null;

    let fiber = (el as any)[fiberKey];
    for (let depth = 0; depth < 18 && fiber; depth++) {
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

function findUserTargetsInCall(): Map<string, MatchedUserTarget> {
    const map = new Map<string, MatchedUserTarget>();
    const callContainer = document.querySelector('[class*="callContainer_"]') as HTMLElement | null;
    if (!callContainer) return map;

    // 1. Tenta tiles grandes (canais de voz de servidor)
    const tileCandidates = Array.from(
        callContainer.querySelectorAll('[class*="tile_"], [class*="tileContainer_"]')
    ) as HTMLElement[];

    for (const el of tileCandidates) {
        if (el.closest(".cs-stage, .cs-tile-overlay, .cs-avatar-live-ring")) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 140 || rect.height < 100) continue;

        const userId = extractUserIdFromFiber(el) || extractUserIdFromDom(el);
        if (!userId) continue;

        const existing = map.get(userId);
        if (!existing || existing.el.contains(el)) {
            map.set(userId, { el, isCompactAvatar: false });
        }
    }

    // 2. Fallback para bolinhas/avatares em chamadas de DM
    const avatarCandidates = Array.from(
        callContainer.querySelectorAll('[class*="callAvatarWrapper_"], [class*="voiceCallWrapper_"], [class*="avatarWrapper_"]')
    ) as HTMLElement[];

    for (const el of avatarCandidates) {
        if (el.closest(".cs-stage, .cs-tile-overlay, .cs-avatar-live-ring")) continue;
        // Ignora o avatar pequeno do cabeçalho no topo (top < 50px relativo ao callContainer)
        const callRect = callContainer.getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        if (rect.top - callRect.top < 44) continue;
        if (rect.width < 48 || rect.height < 48) continue;

        const userId = extractUserIdFromFiber(el) || extractUserIdFromDom(el);
        if (!userId || map.has(userId)) continue;

        map.set(userId, { el, isCompactAvatar: true });
    }

    return map;
}

interface SingleTileCardProps {
    target: MatchedUserTarget;
    displayName: string;
    isSelf: boolean;
    isActivelyWatching: boolean;
    remoteStream: RemoteScreenStream | null;
    localVideoTrack: MediaStreamTrack | null;
    onWatch: () => void;
    onStopSharing: () => void;
}

function SingleTileCard({
    target,
    displayName,
    isSelf,
    isActivelyWatching,
    remoteStream,
    localVideoTrack,
    onWatch,
    onStopSharing,
}: SingleTileCardProps) {
    const videoRef = React.useRef<HTMLVideoElement | null>(null);
    const { el: container, isCompactAvatar } = target;

    React.useEffect(() => {
        const computed = window.getComputedStyle(container);
        if (computed.position === "static") {
            container.style.position = "relative";
        }
    }, [container]);

    React.useEffect(() => {
        if (isCompactAvatar) return;
        const videoEl = videoRef.current;
        if (!videoEl) return;

        if (remoteStream?.videoTrack) {
            remoteStream.videoTrack.attach(videoEl);
            return () => {
                remoteStream.videoTrack?.detach(videoEl);
            };
        }

        if (isSelf && localVideoTrack) {
            videoEl.srcObject = new MediaStream([localVideoTrack]);
            return () => {
                videoEl.srcObject = null;
            };
        }
    }, [isCompactAvatar, remoteStream?.videoTrack, isSelf, localVideoTrack]);

    // Modo bolinha (chamada de DM): anel vermelho + selo "AO VIVO" clicável direto no avatar
    if (isCompactAvatar) {
        const ring = (
            <div
                className="cs-avatar-live-ring"
                title={isSelf ? "Você está ao vivo (clique para abrir prévia)" : `Assistir transmissão de ${displayName}`}
                onClick={e => {
                    e.stopPropagation();
                    onWatch();
                }}
            >
                <span className="cs-avatar-live-tag">AO VIVO</span>
            </div>
        );
        return ReactDOM.createPortal(ring, container);
    }

    // Modo tile grande (canal de voz de servidor): vídeo ao vivo dentro do quadradinho do usuário
    const card = (
        <div
            className="cs-tile-overlay"
            onClick={e => {
                e.stopPropagation();
                onWatch();
            }}
        >
            <video ref={videoRef} className="cs-tile-video" autoPlay playsInline muted />

            <div className="cs-tile-top">
                <span className="cs-live-pill">AO VIVO</span>
            </div>

            <div className="cs-tile-hover">
                <button
                    type="button"
                    className="cs-tile-watch-btn"
                    onClick={e => {
                        e.stopPropagation();
                        onWatch();
                    }}
                >
                    {isSelf
                        ? "Expandir prévia"
                        : isActivelyWatching
                        ? "Assistindo"
                        : "Assistir transmissão"}
                </button>
                {isSelf && (
                    <button
                        type="button"
                        className="cs-tile-stop-btn"
                        onClick={e => {
                            e.stopPropagation();
                            onStopSharing();
                        }}
                    >
                        Parar
                    </button>
                )}
            </div>

            <div className="cs-tile-bottom">
                <span className="cs-tile-username">{displayName}</span>
            </div>
        </div>
    );

    return ReactDOM.createPortal(card, container);
}

export function UserTileStreams({
    manager,
    voiceChannelId,
    selectedChannelId,
    watchingUserId,
    showSelfPreview,
    onWatchUser,
    onExpandSelf,
    onStopSharing,
}: UserTileStreamsProps) {
    const [state, setState] = React.useState<StreamStateSnapshot>(() => manager.getSnapshot());
    const [targets, setTargets] = React.useState<Map<string, MatchedUserTarget>>(() => new Map());

    React.useEffect(() => manager.subscribe(setState), [manager]);

    const isViewingVoiceChannel = Boolean(voiceChannelId && selectedChannelId === voiceChannelId);
    const hasAnyStream = state.isSharing || state.remoteStreams.length > 0;
    const isFocusOpen = Boolean(watchingUserId || showSelfPreview);

    React.useEffect(() => {
        if (!isViewingVoiceChannel || !hasAnyStream || isFocusOpen) {
            setTargets(new Map());
            return;
        }

        const scan = () => {
            setTargets(findUserTargetsInCall());
        };

        scan();
        const timer = window.setInterval(scan, 800);
        const observer = new MutationObserver(scan);
        const root = document.querySelector('[class*="callContainer_"]') || document.body;
        observer.observe(root, { childList: true, subtree: true });

        return () => {
            window.clearInterval(timer);
            observer.disconnect();
        };
    }, [isViewingVoiceChannel, hasAnyStream, isFocusOpen, state.remoteStreams.length, state.isSharing]);

    if (!isViewingVoiceChannel || !hasAnyStream || isFocusOpen) return null;

    const currentUser = UserStore.getCurrentUser();
    const selfId = currentUser?.id;
    const selfName = currentUser?.globalName || currentUser?.username || "Você";

    const items: React.ReactNode[] = [];

    if (state.isSharing && selfId && state.localVideoTrack) {
        const selfTarget = targets.get(selfId);
        if (selfTarget) {
            items.push(
                <SingleTileCard
                    key={`self-${selfId}`}
                    target={selfTarget}
                    displayName={selfName}
                    isSelf
                    isActivelyWatching={false}
                    remoteStream={null}
                    localVideoTrack={state.localVideoTrack}
                    onWatch={onExpandSelf}
                    onStopSharing={onStopSharing}
                />
            );
        }
    }

    for (const remote of state.remoteStreams) {
        const target = targets.get(remote.participantId);
        if (!target) continue;
        items.push(
            <SingleTileCard
                key={`remote-${remote.participantId}`}
                target={target}
                displayName={remote.displayName}
                isSelf={false}
                isActivelyWatching={watchingUserId === remote.participantId}
                remoteStream={remote}
                localVideoTrack={null}
                onWatch={() => onWatchUser(remote.participantId)}
                onStopSharing={onStopSharing}
            />
        );
    }

    return <>{items}</>;
}
