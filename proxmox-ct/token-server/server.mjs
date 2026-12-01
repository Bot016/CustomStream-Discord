import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WATCH_HTML_PATH = path.join(__dirname, "watch.html");

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 3001);
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || "";
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || "";
const LIVEKIT_PUBLIC_URL = process.env.LIVEKIT_PUBLIC_URL || "";
const LIVEKIT_INTERNAL_URL = process.env.LIVEKIT_INTERNAL_URL || "http://127.0.0.1:7880";
const ROOM_SECRET = process.env.ROOM_SECRET || "";

if (!LIVEKIT_API_KEY || !LIVEKIT_API_SECRET || !LIVEKIT_PUBLIC_URL || !ROOM_SECRET) {
    console.error("Faltam variáveis: LIVEKIT_API_KEY, LIVEKIT_API_SECRET, LIVEKIT_PUBLIC_URL ou ROOM_SECRET.");
    process.exit(1);
}

const roomService = new RoomServiceClient(LIVEKIT_INTERNAL_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET);

function safeEqual(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, status, data) {
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
    });
    res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 16 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on("data", chunk => {
            size += chunk.length;
            if (size > maxBytes) {
                reject(new Error("Payload muito grande"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
                reject(new Error("JSON inválido"));
            }
        });
        req.on("error", reject);
    });
}

// Rate-limit simples contra força bruta em /api/token (máx 10 erros por IP em 5 min)
const failedAttempts = new Map();
const MAX_FAILS = 10;
const WINDOW_MS = 5 * 60 * 1000;

function getClientIp(req) {
    const fwd = req.headers["x-forwarded-for"];
    if (typeof fwd === "string" && fwd.trim()) return fwd.split(",")[0].trim();
    return req.socket?.remoteAddress || "unknown";
}

function isRateLimited(ip) {
    const entry = failedAttempts.get(ip);
    if (!entry) return false;
    if (Date.now() > entry.resetAt) {
        failedAttempts.delete(ip);
        return false;
    }
    return entry.count >= MAX_FAILS;
}

function recordFailure(ip) {
    const now = Date.now();
    const entry = failedAttempts.get(ip);
    if (!entry || now > entry.resetAt) {
        failedAttempts.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    } else {
        entry.count += 1;
    }
}

const server = http.createServer(async (req, res) => {
    const pathname = (req.url || "/").split("?")[0];

    if (req.method === "OPTIONS") {
        return sendJson(res, 204, {});
    }

    if (req.method === "GET" && (pathname === "/watch" || pathname === "/api/watch")) {
        try {
            const html = fs.readFileSync(WATCH_HTML_PATH, "utf8");
            res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                "Cache-Control": "no-store",
            });
            return res.end(html);
        } catch {
            return sendJson(res, 404, { error: "watch.html não encontrado" });
        }
    }

    if (req.method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && pathname === "/api/rooms") {
        const ip = getClientIp(req);
        if (isRateLimited(ip)) {
            return sendJson(res, 429, { error: "Muitas tentativas incorretas. Aguarde alguns minutos." });
        }

        try {
            const body = await readJsonBody(req);
            const { secret } = body || {};
            if (!secret || !safeEqual(secret, ROOM_SECRET)) {
                recordFailure(ip);
                return sendJson(res, 401, { error: "Senha do grupo incorreta." });
            }
            failedAttempts.delete(ip);

            const lkRooms = await roomService.listRooms();
            const rooms = [];
            for (const r of lkRooms) {
                if (!r.name) continue;
                let participants = [];
                let streamers = [];
                try {
                    const list = await roomService.listParticipants(r.name);
                    participants = list.map(p => p.name || p.identity);
                    streamers = list
                        .filter(p =>
                            (p.tracks || []).some(
                                t => t.source === TrackSource.SCREEN_SHARE || t.source === 3 || t.source === "SCREEN_SHARE"
                            )
                        )
                        .map(p => p.name || p.identity);
                } catch {
                    // Ignora erro ao listar participantes de uma sala encerrando
                }
                rooms.push({
                    name: r.name,
                    numParticipants: r.numParticipants || participants.length,
                    participants,
                    streamers,
                });
            }
            return sendJson(res, 200, { rooms });
        } catch (err) {
            return sendJson(res, 500, { error: err instanceof Error ? err.message : "Erro ao listar salas" });
        }
    }

    if (req.method === "POST" && pathname === "/api/token") {
        const ip = getClientIp(req);
        if (isRateLimited(ip)) {
            return sendJson(res, 429, { error: "Muitas tentativas incorretas. Aguarde alguns minutos." });
        }

        try {
            const body = await readJsonBody(req);
            const { secret, roomName, identity, displayName } = body || {};

            if (!secret || !safeEqual(secret, ROOM_SECRET)) {
                recordFailure(ip);
                return sendJson(res, 401, { error: "Senha do grupo incorreta." });
            }

            failedAttempts.delete(ip);

            if (!roomName || !identity || typeof roomName !== "string" || typeof identity !== "string") {
                return sendJson(res, 400, { error: "roomName e identity são obrigatórios." });
            }

            const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
                identity: identity.slice(0, 64),
                name: String(displayName || identity).slice(0, 64),
                ttl: "24h",
            });

            at.addGrant({
                room: roomName.slice(0, 64),
                roomJoin: true,
                canPublish: true,
                canSubscribe: true,
                canPublishData: true,
            });

            const token = await at.toJwt();
            return sendJson(res, 200, {
                token,
                livekitUrl: LIVEKIT_PUBLIC_URL,
            });
        } catch (err) {
            return sendJson(res, 400, { error: err instanceof Error ? err.message : "Erro na requisição" });
        }
    }

    return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, HOST, () => {
    console.log(`[token-server] ouvindo em http://${HOST}:${PORT}`);
});
