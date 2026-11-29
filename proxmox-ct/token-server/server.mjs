import crypto from "node:crypto";
import http from "node:http";
import { AccessToken } from "livekit-server-sdk";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 3001);
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || "";
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || "";
const LIVEKIT_PUBLIC_URL = process.env.LIVEKIT_PUBLIC_URL || "";
const ROOM_SECRET = process.env.ROOM_SECRET || "";

if (!LIVEKIT_API_KEY || !LIVEKIT_API_SECRET || !LIVEKIT_PUBLIC_URL || !ROOM_SECRET) {
    console.error("Faltam variáveis: LIVEKIT_API_KEY, LIVEKIT_API_SECRET, LIVEKIT_PUBLIC_URL ou ROOM_SECRET.");
    process.exit(1);
}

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
    if (req.method === "OPTIONS") {
        return sendJson(res, 204, {});
    }

    if (req.method === "GET" && req.url === "/api/health") {
        return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && req.url === "/api/token") {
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
