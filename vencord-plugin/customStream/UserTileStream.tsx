/*
 * CustomStream - Renderiza a transmissão diretamente DENTRO do tile (quadradinho)
 * do usuário que está transmitindo na grade da call do Discord.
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

function findUserTilesInCall(): Map<string, HTMLElement> {
    const map = new Map<string, HTMLElement>();
    const callContainer = document.querySelector('[class*="callContainer_"]') as HTMLElement | null;
    if (!callContainer) return map;

    const candidates = Array.from(
        callContainer.querySelectorAll('[class*="tile_"], [class*="tileContainer_"]')
    ) as HTMLElement[];

    for (const el of candidates) {
        if (el.closest(".cs-stage, .cs-tile-overlay")) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 110 || rect.height < 75) continue;

        const userId = extractUserIdFromFiber(el) || extractUserIdFromDom(el);
        if (!userId) continue;

        // Prefere o container de tile mais interno que ainda tem tamanho real de card
        const existing = map.get(userId);
        if (!existing || existing.contains(el)) {
            map.set(userId, el);
        }
    }

    return map;
}

interface SingleTileCardProps {
    container: HTMLElement;
    displayName: string;
    isSelf: boolean;
    isActivelyWatching: boolean;
    remoteStream: RemoteScreenStream | null;
    localVideoTrack: MediaStreamTrack | null;
    onWatch: () => void;
    onStopSharing: () => void;
}

function SingleTileCard({
    container,
    displayName,
    isSelf,
    isActivelyWatching,
    remoteStream,
    localVideoTrack,
    onWatch,
    onStopSharing,
}: SingleTileCardProps) {
    const videoRef = React.useRef<HTMLVideoElement | null>(null);

    // Garante position: relative no tile nativo do Discord para o overlay encaixar exatamente nele
    React.useEffect(() => {
        const computed = window.getComputedStyle(container);
        if (computed.position === "static") {
            container.style.position = "relative";
        }
    }, [container]);

    React.useEffect(() => {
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
    }, [remoteStream?.videoTrack, isSelf, localVideoTrack]);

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
    const [tiles, setTiles] = React.useState<Map<string, HTMLElement>>(() => new Map());

    React.useEffect(() => manager.subscribe(setState), [manager]);

    const isViewingVoiceChannel = Boolean(voiceChannelId && selectedChannelId === voiceChannelId);
    const hasAnyStream = state.isSharing || state.remoteStreams.length > 0;
    const isFocusOpen = Boolean(watchingUserId || showSelfPreview);

    // Procura os tiles dos usuários na grade da call sempre que houver stream ativa
    React.useEffect(() => {
        if (!isViewingVoiceChannel || !hasAnyStream || isFocusOpen) {
            setTiles(new Map());
            return;
        }

        const scan = () => {
            const found = findUserTilesInCall();
            setTiles(found);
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
        const selfTile = tiles.get(selfId);
        if (selfTile) {
            items.push(
                <SingleTileCard
                    key={`self-${selfId}`}
                    container={selfTile}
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
        const tile = tiles.get(remote.participantId);
        if (!tile) continue;
        items.push(
            <SingleTileCard
                key={`remote-${remote.participantId}`}
                container={tile}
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
