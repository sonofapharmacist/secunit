#!/usr/bin/env bun
/**
 * SecretScan.ts - Secret Scanning CLI
 *
 * Scan directories for sensitive information using TruffleHog.
 * Detects 700+ credential types with entropy analysis and pattern matching.
 * Part of PAI CORE Tools.
 *
 * Usage:
 *   bun ~/.claude/PAI/TOOLS/SecretScan.ts <directory>
 *   bun ~/.claude/PAI/TOOLS/SecretScan.ts . --verbose
 *   bun ~/.claude/PAI/TOOLS/SecretScan.ts . --verify
 *
 *   bun ~/.claude/PAI/TOOLS/SecretScan.ts ~ --notify   # scheduled: alert on live keys, no values
 *
 * @see ~/.claude/skills/_PAI/Workflows/SecretScanning.md
 */

/*

## Options
- --verbose: Show detailed information about each finding
- --json: Output results in JSON format
- --notify: Print a short summary and post a P1 to Pulse /notify if a live credential sits
  anywhere but a credential file, or if the scan fails; a P2 if a provider key there couldn't be
  checked. Never prints a secret. Exit: 0 clean, 1 live keys, 2 scan failed, 3 unchecked keys.
- --verify: Attempt to verify if credentials are active

## What it detects
- API keys (OpenAI, AWS, GitHub, Stripe, etc.)
- OAuth tokens
- Private keys
- Database connection strings
- And 700+ other credential types
*/

import { spawn } from 'child_process';
import { existsSync } from 'fs';

interface TruffleHogFinding {
  SourceMetadata: {
    Data: {
      Filesystem: {
        file: string;
        line: number;
      }
    }
  };
  DetectorType: string;
  DetectorName?: string;
  DecoderName: string;
  Verified: boolean;
  /** Set when the check itself failed (network down, rate limit), so the key may be live. */
  VerificationError?: string;
  Raw: string;
  RawV2: string;
  Redacted: string;
  ExtraData: any;
}

async function runTruffleHog(targetDir: string, options: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ['filesystem', targetDir, '--json', '--no-update', ...options];
    
    console.log(`🔍 Running TruffleHog scan on: ${targetDir}\n`);
    console.log(`⏳ This may take a moment...\n`);
    
    const trufflehog = spawn('trufflehog', args);
    let output = '';
    let errorOutput = '';
    
    trufflehog.stdout.on('data', (data) => {
      output += data.toString();
    });
    
    trufflehog.stderr.on('data', (data) => {
      errorOutput += data.toString();
    });
    
    trufflehog.on('close', (code) => {
      if (code !== 0 && code !== 183) { // 183 = findings detected
        reject(new Error(`TruffleHog exited with code ${code}: ${errorOutput}`));
      } else {
        resolve(output);
      }
    });
    
    trufflehog.on('error', (err) => {
      reject(err);
    });
  });
}

function parseTruffleHogOutput(output: string): TruffleHogFinding[] {
  const findings: TruffleHogFinding[] = [];
  const lines = output.split('\n').filter(line => line.trim());
  
  for (const line of lines) {
    try {
      const finding = JSON.parse(line);
      if (finding.SourceMetadata?.Data?.Filesystem) {
        findings.push(finding);
      }
    } catch (e) {
      // Skip non-JSON lines
    }
  }
  
  return findings;
}

function formatFindings(findings: TruffleHogFinding[], verbose: boolean) {
  if (findings.length === 0) {
    console.log('✅ No sensitive information found!');
    return;
  }
  
  console.log(`🚨 Found ${findings.length} potential secret${findings.length > 1 ? 's' : ''}:\n`);
  console.log('─'.repeat(60));
  
  // Group by severity
  const verified = findings.filter(f => f.Verified);
  const unverified = findings.filter(f => !f.Verified);
  
  if (verified.length > 0) {
    console.log('\n🔴 VERIFIED SECRETS (ACTIVE CREDENTIALS!)');
    console.log('─'.repeat(60));
    for (const finding of verified) {
      displayFinding(finding, verbose);
    }
  }
  
  if (unverified.length > 0) {
    console.log('\n⚠️  POTENTIAL SECRETS (Unverified)');
    console.log('─'.repeat(60));
    for (const finding of unverified) {
      displayFinding(finding, verbose);
    }
  }
  
  // Summary
  console.log('\n📋 SUMMARY & URGENT ACTIONS:');
  console.log('─'.repeat(60));
  
  if (verified.length > 0) {
    console.log('\n🚨 CRITICAL - VERIFIED ACTIVE CREDENTIALS FOUND:');
    console.log('1. IMMEDIATELY rotate/revoke these credentials');
    console.log('2. Check if these were ever pushed to a public repository');
    console.log('3. Audit logs for any unauthorized access');
    console.log('4. Move all secrets to environment variables or secret vaults');
  }
  
  console.log('\n🛡️  RECOMMENDATIONS:');
  console.log('1. Never commit secrets to git repositories');
  console.log('2. Use .env files for local development (add to .gitignore)');
  console.log('3. Use secret management services for production');
  console.log('4. Set up pre-commit hooks to prevent secret commits');
  console.log('5. Run: git filter-branch or BFG to remove secrets from git history');
}

function displayFinding(finding: TruffleHogFinding, verbose: boolean) {
  const file = finding.SourceMetadata.Data.Filesystem.file;
  const line = finding.SourceMetadata.Data.Filesystem.line || 'unknown';
  const type = finding.DetectorType;
  const verified = finding.Verified ? '✓ VERIFIED' : '✗ Unverified';
  
  console.log(`\n📄 ${file}`);
  console.log(`   Type: ${type} ${verified}`);
  console.log(`   Line: ${line}`);
  
  if (verbose) {
    console.log(`   Secret: ${finding.Redacted}`);
    if (finding.ExtraData) {
      console.log(`   Details: ${JSON.stringify(finding.ExtraData, null, 2)}`);
    }
  }
  
  // Recommendations based on type
  const recommendations: { [key: string]: string } = {
    'OpenAI': 'Revoke at platform.openai.com, use OPENAI_API_KEY env var',
    'AWS': 'Rotate via AWS IAM immediately, use AWS Secrets Manager',
    'GitHub': 'Revoke at github.com/settings/tokens, use GitHub Secrets',
    'Stripe': 'Roll key at dashboard.stripe.com, use STRIPE_SECRET_KEY env var',
    'Slack': 'Revoke at api.slack.com/apps, use environment variables',
    'Google': 'Revoke at console.cloud.google.com, use Secret Manager',
  };
  
  const recommendation = Object.entries(recommendations)
    .find(([key]) => String(type).includes(key))?.[1] || 
    'Remove from code and use secure secret management';
    
  console.log(`   💡 Fix: ${recommendation}`);
}

/** Files whose job is to hold a credential. A live key here is expected; anywhere else is a leak. */
const CREDENTIAL_FILE = /(?:^|\/)(?:\.env(?!\.(?:example|sample|template|dist|bak|old|orig|backup)$)(?:\.[\w-]+)?|auth\.json|\.credentials\.json|hosts\.yml|\.netrc|id_[a-z0-9]+)$/;

/** Connection strings and URLs name their own host, and most are samples (db.example.com) that can never be
 *  checked. Alerting on them would fire every week, so scheduledScan only counts them in the log. */
const NAMES_OWN_HOST = /^[a-z][a-z0-9+.-]*:\/\//i;

const LOCKFILE = /(?:^|\/)(?:[\w.-]+\.lock|bun\.lockb|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|go\.sum)$/;

/** Matches that are almost never keys, so a failed check says nothing. Only the "couldn't check" alert skips them:
 *  a key confirmed live still alerts. TruffleHog's GitLab rule takes any 20-odd characters near the word "gitlab"
 *  (URL slugs, headings), so an old GitLab token without glpat- is missed here if its check fails. */
function unlikelyKey(f: TruffleHogFinding): boolean {
  const file = f.SourceMetadata.Data.Filesystem.file;
  return (/^gitlab/i.test(String(f.DetectorName ?? '')) && !f.Raw.startsWith('glpat-'))
    || (LOCKFILE.test(file) && /^[0-9a-f]{32,}$/i.test(f.Raw))
    || file.endsWith('.pyc');
}

const outsideCredentialFile = (f: TruffleHogFinding) => !CREDENTIAL_FILE.test(f.SourceMetadata.Data.Filesystem.file);
const checkFailed = (f: TruffleHogFinding) => !f.Verified && !!f.VerificationError && outsideCredentialFile(f);

/** One line per provider: distinct live keys and the files they leaked into. No values. */
export function leakSummary(findings: TruffleHogFinding[]): string[] {
  return summarize(findings.filter(f => f.Verified && outsideCredentialFile(f)), 'live key(s)');
}

/** Same, for provider keys whose check failed. The error text is left out: it can quote the credential. */
export function uncheckedSummary(findings: TruffleHogFinding[]): string[] {
  return summarize(findings.filter(f => checkFailed(f) && !NAMES_OWN_HOST.test(f.Raw) && !unlikelyKey(f)), 'unchecked key(s)');
}

function summarize(findings: TruffleHogFinding[], what: string): string[] {
  const by = new Map<string, { keys: Set<string>; files: Set<string> }>();
  for (const f of findings) {
    const file = f.SourceMetadata.Data.Filesystem.file;
    const name = String(f.DetectorName ?? f.DetectorType);
    const e = by.get(name) ?? { keys: new Set(), files: new Set() };
    e.keys.add(f.Raw);
    e.files.add(file);
    by.set(name, e);
  }
  return [...by].map(([name, e]) =>
    `${name}: ${e.keys.size} ${what} in ${e.files.size} file(s), e.g. ${[...e.files][0]}`);
}

async function postAlert(severity: 'P1' | 'P2', title: string, message: string): Promise<void> {
  const url = process.env.PAI_NOTIFY_URL ?? 'http://localhost:31337/notify';
  try {
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, message, severity, source: 'secret-scan' }),
      signal: AbortSignal.timeout(10_000),
    });
    console.log(res.ok ? `Pulse notified (HTTP ${res.status})` : `Pulse notify failed: HTTP ${res.status}`);
  } catch (e) { console.log(`Pulse notify failed: ${e}`); }
}

async function scheduledScan(targetDir: string): Promise<number> {
  try {
    if (!existsSync(targetDir)) throw new Error(`directory not found: ${targetDir}`);
    const findings = parseTruffleHogOutput(await runTruffleHog(targetDir, []));
    const leaks = leakSummary(findings);
    console.log(`SecretScan: ${findings.length} candidates, ${leaks.length} provider(s) with live keys outside credential files`);
    const unchecked = uncheckedSummary(findings);
    const urls = findings.filter(f => checkFailed(f) && NAMES_OWN_HOST.test(f.Raw)).length;
    const unlikely = findings.filter(f => checkFailed(f) && !NAMES_OWN_HOST.test(f.Raw) && unlikelyKey(f)).length;
    console.log(`SecretScan: ${unchecked.length} provider(s) with keys that couldn't be checked; log only: ${urls} URL credential(s) and ${unlikely} unlikely key(s) not checked`);
    for (const l of [...leaks, ...unchecked]) console.log(`  ${l}`);
    if (leaks.length) {
      await postAlert('P1', 'Live credentials in plain text', [...leaks, ...unchecked].join('\n'));
      return 1;
    }
    if (!unchecked.length) return 0;
    await postAlert('P2', "Secret scan couldn't check some keys", `They may be live. Rerun the scan.\n${unchecked.join('\n')}`);
    return 3;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    console.log(`SecretScan FAILED: ${why}`);
    await postAlert('P1', 'Weekly secret scan failed', why.slice(0, 300));
    return 2;
  }
}

async function main() {
  const targetDir = process.argv[2] || process.cwd();
  if (process.argv.includes('--notify')) process.exit(await scheduledScan(targetDir));
  const verbose = process.argv.includes('--verbose');
  const jsonOutput = process.argv.includes('--json');
  const verify = process.argv.includes('--verify');
  // --strict: exit 1 on ANY finding, verified or not. Release gates use this: an
  // unverifiable credential (a private key, a token for a host TruffleHog can't reach,
  // a live key whose verifier was rate-limited) is still a leak. Default mode keeps the
  // original verified-only exit for interactive use.
  const strict = process.argv.includes('--strict');

  if (!existsSync(targetDir)) {
    console.error(`❌ Directory not found: ${targetDir}`);
    process.exit(1);
  }
  
  // Check if trufflehog is installed
  try {
    await runTruffleHog('--help', []);
  } catch (error) {
    console.error('❌ TruffleHog is not installed or not in PATH');
    console.error('Install with: brew install trufflehog');
    process.exit(1);
  }
  
  try {
    const options = [];
    if (verify) {
      options.push('--verify');
    }
    
    const output = await runTruffleHog(targetDir, options);
    
    if (jsonOutput) {
      console.log(output);
    } else {
      const findings = parseTruffleHogOutput(output);
      formatFindings(findings, verbose);
    }
    
    // Exit with error code if verified secrets found (or any finding under --strict)
    const findings = parseTruffleHogOutput(output);
    if (strict ? findings.length > 0 : findings.some(f => f.Verified)) {
      process.exit(1);
    }
  } catch (error) {
    console.error(`❌ Error running TruffleHog: ${error.message}`);
    process.exit(1);
  }
}

if (import.meta.main) main().catch((e) => { console.error(e); process.exit(1); });