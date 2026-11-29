/*
 * CustomStream - Native IPC Helpers (Electron Main Process)
 *
 * Roda no processo Node.js do Electron para:
 * 1. Pedir o token JWT ao servidor sem bloqueios de CORS/CSP.
 * 2. Quando configurado um IP local (para redes sem NAT Loopback), conectar direto pela LAN
 *    com TLS+SNI válido e abrir uma ponte local 127.0.0.1 para o WebSocket do LiveKit.
 * 3. Listar telas/janelas via desktopCapturer no Discord Desktop.
 */

import { desktopCapturer, IpcMainInvokeEvent } from "electron";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";

export interface TokenRequestPayload {
    serverUrl: string;
    localServerIp?: string;
    secret: string;
    roomName: string;
    identity: string;
    displayName: string;
}

export interface TokenResponse {
    ok: boolean;
    token?: string;
    livekitUrl?: string;
    usedLocalBridge?: boolean;
    error?: string;
}

export interface DesktopSourceItem {
    id: string;
    name: string;
    thumbnail: string;
}

interface BridgeState {
    server: http.Server;
    port: number;
    targetKey: string;
}

let activeBridge: BridgeState | null = null;

function ensureLocalBridge(targetIp: string, targetPort: number, targetHostname: string, targetHostHeader: string): Promise<number> {
    const targetKey = `${targetIp}:${targetPort}:${targetHostname}`;
    if (activeBridge && activeBridge.targetKey === targetKey) {
        return Promise.resolve(activeBridge.port);
    }

    if (activeBridge) {
        try {
            activeBridge.server.close();
        } catch {
            // Ignora erro ao fechar ponte anterior
        }
        activeBridge = null;
    }

    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            const headers: http.OutgoingHttpHeaders = { ...req.headers, host: targetHostHeader };
            const upstreamReq = https.request(
                {
                    host: targetIp,
                    port: targetPort,
                    servername: targetHostname,
                    path: req.url || "/",
                    method: req.method || "GET",
                    headers,
                },
                upstreamRes => {
                    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
                    upstreamRes.pipe(res);
                }
            );

            upstreamReq.on("error", err => {
                if (!res.headersSent) {
                    res.writeHead(502, { "Content-Type": "text/plain" });
                }
                res.end(`Bridge error: ${err.message}`);
            });

            req.pipe(upstreamReq);
        });

        server.on("upgrade", (req, clientSocket, head) => {
            const upstream = tls.connect(
                {
                    host: targetIp,
                    port: targetPort,
                    servername: targetHostname,
                },
                () => {
                    const lines = [`${req.method || "GET"} ${req.url || "/"} HTTP/1.1`];
                    let hasHost = false;
                    for (let i = 0; i < req.rawHeaders.length; i += 2) {
                        const key = req.rawHeaders[i];
                        const val = req.rawHeaders[i + 1];
                        if (key.toLowerCase() === "host") {
                            lines.push(`Host: ${targetHostHeader}`);
                            hasHost = true;
                        } else {
                            lines.push(`${key}: ${val}`);
                        }
                    }
                    if (!hasHost) {
                        lines.push(`Host: ${targetHostHeader}`);
                    }
                    lines.push("", "");

                    upstream.write(lines.join("\r\n"));
                    if (head && head.length > 0) {
                        upstream.write(head);
                    }
                    upstream.pipe(clientSocket);
                    clientSocket.pipe(upstream);
                }
            );

            upstream.on("error", () => clientSocket.destroy());
            upstream.on("close", () => clientSocket.destroy());
            clientSocket.on("error", () => upstream.destroy());
            clientSocket.on("close", () => upstream.destroy());
        });

        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            if (!addr || typeof addr === "string") {
                reject(new Error("Falha ao iniciar ponte local 127.0.0.1"));
                return;
            }
            activeBridge = { server, port: addr.port, targetKey };
            resolve(addr.port);
        });
    });
}

function postJsonOverLocalTls(
    targetIp: string,
    targetPort: number,
    targetHostname: string,
    targetHostHeader: string,
    path: string,
    bodyObj: Record<string, unknown>,
    timeoutMs: number
): Promise<{ status: number; data: any }> {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify(bodyObj);
        const req = https.request(
            {
                host: targetIp,
                port: targetPort,
                servername: targetHostname,
                path,
                method: "POST",
                timeout: timeoutMs,
                headers: {
                    Host: targetHostHeader,
                    "Content-Type": "application/json",
                    "Content-Length": Buffer.byteLength(body),
                },
            },
            res => {
                const chunks: Buffer[] = [];
                res.on("data", chunk => chunks.push(Buffer.from(chunk)));
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    let data: any = {};
                    try {
                        data = JSON.parse(text);
                    } catch {
                        // Ignora JSON inválido
                    }
                    resolve({ status: res.statusCode || 0, data });
                });
            }
        );

        req.on("timeout", () => {
            req.destroy(new Error("ETIMEDOUT (LAN)"));
        });
        req.on("error", reject);
        req.write(body);
        req.end();
    });
}

export async function requestStreamToken(
    _: IpcMainInvokeEvent,
    payload: TokenRequestPayload
): Promise<TokenResponse> {
    const baseUrl = payload.serverUrl.replace(/\/+$/, "");
    const localIp = (payload.localServerIp || "").trim();
    const requestBody = {
        secret: payload.secret,
        roomName: payload.roomName,
        identity: payload.identity,
        displayName: payload.displayName,
    };

    // Se o usuário configurou IP local (casa sem NAT Loopback), tenta LAN primeiro com timeout curto (1s)
    if (localIp) {
        try {
            const parsed = new URL(baseUrl);
            const targetPort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
            const targetHostname = parsed.hostname;
            const targetHostHeader = parsed.host;

            const { status, data } = await postJsonOverLocalTls(
                localIp,
                targetPort,
                targetHostname,
                targetHostHeader,
                "/api/token",
                requestBody,
                1200
            );

            if (status >= 200 && status < 300 && data?.token) {
                const bridgePort = await ensureLocalBridge(localIp, targetPort, targetHostname, targetHostHeader);
                return {
                    ok: true,
                    token: data.token,
                    livekitUrl: `ws://127.0.0.1:${bridgePort}`,
                    usedLocalBridge: true,
                };
            }

            // Se a LAN respondeu 401/400 (ex: senha errada), retorna direto sem cair pro fallback público
            if (status >= 400 && status < 500) {
                return {
                    ok: false,
                    error: data?.error || `HTTP ${status}`,
                };
            }
        } catch {
            // Fora de casa / LAN inacessível: segue automaticamente para a URL pública abaixo
        }
    }

    try {
        const res = await fetch(`${baseUrl}/api/token`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(8000),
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
            usedLocalBridge: false,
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

export function closeLocalBridge(_: IpcMainInvokeEvent): void {
    if (activeBridge) {
        try {
            activeBridge.server.close();
        } catch {
            // Ignora
        }
        activeBridge = null;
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
