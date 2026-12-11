/**
 * Test preload (bunfig.toml): route security events to a throwaway dir.
 *
 * Tests exercise real inspectors and spawn real hooks, and every block/alert they
 * provoke used to land in PAI/MEMORY/SECURITY beside genuine trips — 22 fixture
 * canary events in October 2026 alone, which made the log useless as evidence.
 * Spawned hooks inherit process.env, so this covers subprocess contract tests too.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll } from 'bun:test';

const dir = mkdtempSync(join(tmpdir(), 'pai-test-security-log-'));
process.env.PAI_SECURITY_LOG_DIR = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));
