#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const PUBLIC_OUT = "packages/conclave/public/frontend-provenance.json";

const servedAssets = [
  "packages/conclave/public/index.html",
  "packages/conclave/public/verify.html",
  "packages/conclave/public/app.js",
  "packages/conclave/public/verify.js",
  "packages/conclave/public/e2ee-browser.js",
  "packages/conclave/public/attestation-browser.js",
  "packages/conclave/public/app.css",
  "packages/conclave/public/site.css",
];

const sourceFiles = [
  "packages/conclave/src/browser-e2ee-chat.ts",
  "packages/conclave/src/browser-attestation.ts",
  "packages/conclave/public/app.js",
  "packages/conclave/public/verify.js",
  "packages/conclave/public/index.html",
  "packages/conclave/public/verify.html",
  "packages/conclave/public/app.css",
  "packages/conclave/public/site.css",
  "scripts/generate-frontend-provenance.mjs",
];

function sha256(buf) {
  const hash = createHash("sha256").update(buf).digest();
  return {
    hex: hash.toString("hex"),
    sri: `sha256-${hash.toString("base64")}`,
  };
}

function fileEntry(path) {
  const bytes = readFileSync(path);
  return {
    path,
    bytes: bytes.length,
    sha256: sha256(bytes),
  };
}

function git(args, fallback = null) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return fallback;
  }
}

const manifest = {
  schema: "conclave.frontend.provenance.v1",
  generated_at: new Date().toISOString(),
  purpose:
    "Hashes for the exact frontend assets served by Conclave. Users and reviewers can compare these hashes against independently obtained source/build artifacts.",
  git: {
    commit: git(["rev-parse", "HEAD"], "unknown"),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"], "unknown"),
    dirty: Boolean(git(["status", "--porcelain"], "")),
  },
  build: {
    commands: [
      "npm run sync:attestation-browser",
      "npm run sync:e2ee-browser",
      "npm run sync:frontend-provenance",
    ],
    node: process.version,
  },
  limits: [
    "This manifest is served by Conclave, so it is a transparency artifact, not independent proof by itself.",
    "Independent proof requires comparing these hashes to a public repository, release artifact, or another mirror not controlled by Conclave.",
  ],
  served_assets: servedAssets.filter(existsSync).map(fileEntry),
  source_files: sourceFiles.filter(existsSync).map(fileEntry),
};

writeFileSync(PUBLIC_OUT, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`wrote ${PUBLIC_OUT}`);
