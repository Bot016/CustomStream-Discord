/*
 * CustomStream - Native IPC Helpers (Electron Main Process)
 *
 * Roda no processo Node.js do Electron para:
 * 1. Pedir o token JWT ao servidor na OCI sem sofrer bloqueios de CORS/CSP do renderer do Discord.
 * 2. Listar telas/janelas via desktopCapturer no Discord Desktop (fallback quando getDisplayMedia não está disponível).
 */

import { desktopCapturer, IpcMainInvokeEvent } from "electron";

export interface TokenRequestPayload {
    serverUrl: string;
    secret: string;
    roomName: string;
    identity: string;
    displayName: string;
}

export interface TokenResponse {
    ok: boolean;
    token?: string;
    livekitUrl?: string;
    error?: string;
}

export interface DesktopSourceItem {
    id: string;
    name: string;
    thumbnail: string;
}

export async function requestStreamToken(
    _: IpcMainInvokeEvent,
    payload: TokenRequestPayload
): Promise<TokenResponse> {
    try {
        const baseUrl = payload.serverUrl.replace(/\/+$/, "");
        const res = await fetch(`${baseUrl}/api/token`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                secret: payload.secret,
                roomName: payload.roomName,
                identity: payload.identity,
                displayName: payload.displayName,
            }),
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
            return {
                ok: false,
                error: data?.error || `HTTP ${res.status}`,
            };
        }

        return {
            ok: true,
            token: data.token,
            livekitUrl: data.livekitUrl,
        };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const cause = (err as any)?.cause;
        const detail = cause?.code || cause?.message || "";
        return {
            ok: false,
            error: detail ? `${msg} (${detail})` : msg,
        };
    }
}

export async function getDesktopSources(
    _: IpcMainInvokeEvent
): Promise<{ ok: boolean; sources?: DesktopSourceItem[]; error?: string }> {
    try {
        const sources = await desktopCapturer.getSources({
            types: ["screen", "window"],
            thumbnailSize: { width: 320, height: 180 },
            fetchWindowIcons: false,
        });

        return {
            ok: true,
            sources: sources.map(s => ({
                id: s.id,
                name: s.name,
                thumbnail: s.thumbnail.toDataURL(),
            })),
        };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const cause = (err as any)?.cause;
        const detail = cause?.code || cause?.message || "";
        return {
            ok: false,
            error: detail ? `${msg} (${detail})` : msg,
        };
    }
}
