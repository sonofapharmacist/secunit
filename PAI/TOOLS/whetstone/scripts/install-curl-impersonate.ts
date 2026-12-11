#!/usr/bin/env bun
/**
 * Download curl-impersonate, verify it against a pinned sha256, and unpack it into vendor/.
 * The digest is pinned here, in code: bumping the version means editing this file and reviewing the release.
 *
 * Usage: bun scripts/install-curl-impersonate.ts
 */
import { mkdirSync, existsSync, rmSync } from "fs";
import { join } from "path";

const VERSION = "v2.3.3"; // released 2026-11-27
const ASSET = `curl-impersonate-${VERSION}.x86_64-linux-gnu.tar.gz`;
const SHA256 = "822cd5932e48dd7fb2dbd655d1aaa3de6334acd55b1fbe35566aa40765c43f55";
const URL_ = `https://github.com/lexiforest/curl-impersonate/releases/download/${VERSION}/${ASSET}`;

const root = join(import.meta.dir, "..");
const vendor = join(root, "vendor", "curl-impersonate");

if (process.arch !== "x64" || process.platform !== "linux") {
  console.error(`unsupported platform ${process.platform}/${process.arch}: only linux/x64 is pinned`);
  process.exit(2);
}

const response = await fetch(URL_, { redirect: "follow" });
if (!response.ok) {
  console.error(`download failed: HTTP ${response.status}`);
  process.exit(1);
}
const bytes = new Uint8Array(await response.arrayBuffer());
const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
if (digest !== SHA256) {
  console.error(`sha256 mismatch for ${ASSET}\n  expected ${SHA256}\n  got      ${digest}`);
  process.exit(1);
}

if (existsSync(vendor)) rmSync(vendor, { recursive: true });
mkdirSync(vendor, { recursive: true });
const tarball = join(vendor, ASSET);
await Bun.write(tarball, bytes);
const tar = Bun.spawnSync(["tar", "-xzf", tarball, "-C", vendor], { stdio: ["ignore", "pipe", "pipe"] });
if (tar.exitCode !== 0) {
  console.error(`tar failed: ${tar.stderr.toString()}`);
  process.exit(1);
}
rmSync(tarball);
console.log(`curl-impersonate ${VERSION} verified (${digest.slice(0, 12)}…) and unpacked to ${vendor}`);
