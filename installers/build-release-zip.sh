#!/usr/bin/env bash
set -euo pipefail

# Compila o Vencord e gera custom-vencord-dist.zip contendo apenas a pasta dist/
# (pronto para subir em um GitHub Release ou servir direto via Nginx)

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${REPO_DIR}"

echo "==> Compilando Vencord..."
pnpm build

OUT_ZIP="${REPO_DIR}/custom-vencord-dist.zip"
rm -f "${OUT_ZIP}"

echo "==> Empacotando dist/ em ${OUT_ZIP}..."
node -e '
const fs = require("fs");
const path = require("path");
const { zipSync } = require("fflate");

const distDir = path.join(process.cwd(), "dist");
const allowed = [
    "patcher.js",
    "preload.js",
    "renderer.js",
    "renderer.css",
    "vencordDesktopMain.js",
    "vencordDesktopPreload.js",
    "vencordDesktopRenderer.js",
    "vencordDesktopRenderer.css",
];

const entries = {};
for (const file of allowed) {
    const full = path.join(distDir, file);
    if (fs.existsSync(full)) {
        entries["dist/" + file] = new Uint8Array(fs.readFileSync(full));
    }
}

const zipped = zipSync(entries, { level: 9 });
fs.writeFileSync("custom-vencord-dist.zip", zipped);
console.log("Gerado custom-vencord-dist.zip (" + (zipped.length / 1024).toFixed(1) + " KB)");
'
