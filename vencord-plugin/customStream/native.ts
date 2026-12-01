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
import { type ChildProcess, execFile, spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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

export interface LinuxAudioAppItem {
    key: string;
    label: string;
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

        const livekitUrlStr = String(data.livekitUrl || "");
        try {
            const lkParsed = new URL(livekitUrlStr);
            if (lkParsed.protocol === "wss:" || lkParsed.protocol === "https:") {
                const targetPort = Number(lkParsed.port || 443);
                const targetHostname = lkParsed.hostname;
                const targetHostHeader = lkParsed.host;
                // Sempre usa ponte local 127.0.0.1 para sinalização WS/HTTP do LiveKit:
                // evita bloqueio da CSP (connect-src) do Discord/Vesktop e cache antigo de DNS no Chromium.
                // A mídia WebRTC (UDP 7882 / TCP 7881) continua indo 100% direto ao servidor LiveKit.
                const bridgePort = await ensureLocalBridge(targetHostname, targetPort, targetHostname, targetHostHeader);
                return {
                    ok: true,
                    token: data.token,
                    livekitUrl: `ws://127.0.0.1:${bridgePort}`,
                    usedLocalBridge: true,
                };
            }
        } catch {
            // Se livekitUrl não for URL wss/https padrão, retorna como veio
        }

        return {
            ok: true,
            token: data.token,
            livekitUrl: livekitUrlStr,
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

// ===== Captura de Áudio no Linux Wayland via PipeWire (pw-loopback + pw-link, sem eco do Discord!) =====
const PW_SINK_NODE = "customstream_in";
const PW_MIC_NODE = "customstream_mic";
const PW_MIC_LABEL = "CustomStream_Audio";
const PW_EXCLUDED_RE = /vesktop|discord|webrtc\s*voiceengine|speech-dispatcher|customstream/i;

let linuxLoopbackProc: ChildProcess | null = null;
let linuxRelinkTimer: ReturnType<typeof setInterval> | null = null;
let linuxCleanupRegistered = false;

interface PwDumpObject {
    id: number;
    type?: string;
    info?: {
        direction?: string;
        props?: Record<string, any>;
    };
}

async function readPwDump(): Promise<PwDumpObject[]> {
    const { stdout } = await execFileAsync("pw-dump", [], {
        timeout: 3000,
        maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(stdout) as PwDumpObject[];
}

function getAppKey(props: Record<string, any>): string {
    return String(props["application.name"] || props["node.name"] || "").trim();
}

function isExcludedDiscordAudio(props: Record<string, any>): boolean {
    const combined = [
        props["application.name"],
        props["node.name"],
        props["application.process.binary"],
        props["media.name"],
    ]
        .filter(Boolean)
        .join(" ");
    return PW_EXCLUDED_RE.test(combined);
}

async function linkPipeWireAppsToVirtualSink(targetKey: string): Promise<number> {
    const dump = await readPwDump();

    const sinkNode = dump.find(
        o => o.type === "PipeWire:Interface:Node" && o.info?.props?.["node.name"] === PW_SINK_NODE
    );
    if (!sinkNode) return 0;

    const sinkPorts = dump.filter(
        o =>
            o.type === "PipeWire:Interface:Port" &&
            o.info?.direction === "input" &&
            o.info?.props?.["node.id"] === sinkNode.id
    );
    const inFL = sinkPorts.find(p => p.info?.props?.["audio.channel"] === "FL" || p.info?.props?.["port.name"] === "playback_FL");
    const inFR = sinkPorts.find(p => p.info?.props?.["audio.channel"] === "FR" || p.info?.props?.["port.name"] === "playback_FR");
    if (!inFL || !inFR) return 0;

    const appNodes = dump.filter(o => {
        if (o.type !== "PipeWire:Interface:Node") return false;
        const props = o.info?.props;
        if (!props || props["media.class"] !== "Stream/Output/Audio") return false;
        if (props["node.name"] === PW_SINK_NODE || props["node.name"] === PW_MIC_NODE) return false;
        if (!targetKey || targetKey === "__ALL__") {
            return !isExcludedDiscordAudio(props);
        }
        return getAppKey(props).toLowerCase() === targetKey.toLowerCase();
    });

    const nodeIds = new Set(appNodes.map(n => n.id));
    if (nodeIds.size === 0) return 0;

    const outPorts = dump.filter(
        o =>
            o.type === "PipeWire:Interface:Port" &&
            o.info?.direction === "output" &&
            nodeIds.has(Number(o.info?.props?.["node.id"]))
    );

    let linked = 0;
    for (const port of outPorts) {
        const ch = String(port.info?.props?.["audio.channel"] || "").toUpperCase();
        const name = String(port.info?.props?.["port.name"] || "").toUpperCase();
        const targets: number[] = [];

        if (ch === "FL" || name.endsWith("_FL")) {
            targets.push(inFL.id);
        } else if (ch === "FR" || name.endsWith("_FR")) {
            targets.push(inFR.id);
        } else if (ch === "MONO" || name.endsWith("_MONO")) {
            targets.push(inFL.id, inFR.id);
        } else {
            // Canal desconhecido: envia para ambos os lados
            targets.push(inFL.id, inFR.id);
        }

        for (const dstId of targets) {
            try {
                await execFileAsync("pw-link", [String(port.id), String(dstId)], { timeout: 1500 });
                linked++;
            } catch {
                // Já linkado ou porta encerrada — ignora
            }
        }
    }

    return linked;
}

function cleanupLinuxLoopback() {
    if (linuxRelinkTimer) {
        clearInterval(linuxRelinkTimer);
        linuxRelinkTimer = null;
    }
    if (linuxLoopbackProc) {
        try {
            linuxLoopbackProc.kill("SIGTERM");
        } catch {
            // Ignora
        }
        linuxLoopbackProc = null;
    }
}

export async function listLinuxAudioApps(
    _: IpcMainInvokeEvent
): Promise<{ ok: boolean; supported: boolean; apps: LinuxAudioAppItem[] }> {
    if (process.platform !== "linux") {
        return { ok: true, supported: false, apps: [] };
    }
    try {
        const dump = await readPwDump();
        const byKey = new Map<string, string>();

        for (const o of dump) {
            if (o.type !== "PipeWire:Interface:Node") continue;
            const props = o.info?.props;
            if (!props || props["media.class"] !== "Stream/Output/Audio") continue;
            if (isExcludedDiscordAudio(props)) continue;

            const key = getAppKey(props);
            if (!key) continue;
            const media = String(props["media.name"] || "").trim();
            const label = media && media.toLowerCase() !== key.toLowerCase() && media !== "Playback" && media !== "Playback Stream"
                ? `${key} — ${media.slice(0, 38)}`
                : key;
            if (!byKey.has(key.toLowerCase())) {
                byKey.set(key.toLowerCase(), label);
            }
        }

        const apps: LinuxAudioAppItem[] = [{ key: "__ALL__", label: "Todos os apps (sem Discord · sem eco)" }];
        for (const [k, label] of byKey.entries()) {
            apps.push({ key: k, label });
        }

        return { ok: true, supported: true, apps };
    } catch {
        return { ok: false, supported: false, apps: [] };
    }
}

export async function startLinuxAudioCapture(
    _: IpcMainInvokeEvent,
    targetKey = "__ALL__"
): Promise<{ ok: boolean; deviceLabel?: string; error?: string }> {
    if (process.platform !== "linux") {
        return { ok: false, error: "Captura PipeWire disponível apenas no Linux." };
    }

    cleanupLinuxLoopback();

    if (!linuxCleanupRegistered) {
        linuxCleanupRegistered = true;
        process.once("exit", cleanupLinuxLoopback);
    }

    try {
        const proc = spawn(
            "pw-loopback",
            [
                "--name",
                "customstream-audio",
                `--capture-props=media.class=Audio/Sink node.name=${PW_SINK_NODE} node.description="CustomStream_In" audio.position=[FL,FR]`,
                `--playback-props=media.class=Audio/Source/Virtual node.name=${PW_MIC_NODE} node.description="${PW_MIC_LABEL}" audio.position=[FL,FR]`,
            ],
            { stdio: "ignore" }
        );

        linuxLoopbackProc = proc;
        proc.once("exit", () => {
            if (linuxLoopbackProc === proc) {
                linuxLoopbackProc = null;
                if (linuxRelinkTimer) {
                    clearInterval(linuxRelinkTimer);
                    linuxRelinkTimer = null;
                }
            }
        });

        // Aguarda o nó virtual aparecer no PipeWire (até 1.8s)
        let ready = false;
        for (let i = 0; i < 12; i++) {
            await new Promise(r => setTimeout(r, 150));
            try {
                const dump = await readPwDump();
                const hasSink = dump.some(
                    o => o.type === "PipeWire:Interface:Node" && o.info?.props?.["node.name"] === PW_SINK_NODE
                );
                const hasMic = dump.some(
                    o => o.type === "PipeWire:Interface:Node" && o.info?.props?.["node.name"] === PW_MIC_NODE
                );
                if (hasSink && hasMic) {
                    ready = true;
                    break;
                }
            } catch {
                // Tenta novamente
            }
        }

        if (!ready) {
            cleanupLinuxLoopback();
            return { ok: false, error: "PipeWire pw-loopback não inicializou a tempo." };
        }

        await linkPipeWireAppsToVirtualSink(targetKey);

        // Mantém novos apps/jogos abertos durante a transmissão linkados automaticamente
        linuxRelinkTimer = setInterval(() => {
            void linkPipeWireAppsToVirtualSink(targetKey).catch(() => {});
        }, 2500);

        return { ok: true, deviceLabel: PW_MIC_LABEL };
    } catch (err) {
        cleanupLinuxLoopback();
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export function stopLinuxAudioCapture(_: IpcMainInvokeEvent): void {
    cleanupLinuxLoopback();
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
