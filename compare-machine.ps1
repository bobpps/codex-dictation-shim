# Copy this file to the shim project root on each machine and run with PowerShell.
# Collects effective non-secret settings and runtime versions. Makes no network requests.
$ErrorActionPreference = 'Stop'
try {
    Push-Location -LiteralPath $PSScriptRoot
    try {
        $comparisonCode = @'
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { release } from 'node:os';
import { createHash } from 'node:crypto';
import { loadConfig, parseDotEnv, DEFAULTS } from './src/config.mjs';

try {
  const dotenv = existsSync('.env') ? parseDotEnv(readFileSync('.env', 'utf8')) : {};
  const config = loadConfig(process.env, { dotEnvPath: '.env' });
  const fields = {
    CODEX_TRANSCRIBE_URL: config.transcribeUrl,
    CODEX_ORIGINATOR: config.originator,
    CODEX_USER_AGENT: config.userAgent,
    CODEX_LANGUAGE: config.language,
    CODEX_TIMEOUT_MS: config.requestTimeoutMs,
    SHIM_LOG_TRANSCRIPTS: config.logTranscripts,
    KEEPALIVE_ENABLED: config.keepalive.enabled,
  };
  const settings = {};
  for (const [key, value] of Object.entries(fields)) {
    const envValue = process.env[key];
    const effectiveRaw = envValue ?? dotenv[key];
    const source = effectiveRaw === undefined || String(effectiveRaw).trim() === '' ? 'default' :
      envValue !== undefined ? 'process environment' : '.env';
    let safeValue = value;
    if (key === 'CODEX_TRANSCRIBE_URL') {
      const url = new URL(value);
      safeValue = url.origin + url.pathname;
    }
    settings[key] = { value: safeValue, source, differsFromDefault: DEFAULTS[key] === undefined ?
      value !== null : String(value) !== String(DEFAULTS[key]) };
  }
  const sourceHashes = {};
  for (const path of ['src/codex.mjs', 'src/config.mjs', 'src/http2.mjs']) {
    sourceHashes[path] = existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null;
  }
  const report = {
    recordedAt: new Date().toISOString(),
    runtime: { node: process.version, openssl: process.versions.openssl,
      undici: process.versions.undici ?? null, platform: process.platform, arch: process.arch, osRelease: release() },
    settings,
    environment: Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
      'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_USE_ENV_PROXY',
      'NODE_TLS_REJECT_UNAUTHORIZED'].map(key => [key, Object.keys(process.env).some(k => k.toUpperCase() === key)])),
    sourceHashes,
    note: 'Environment flags report presence only, not whether Node uses them. No auth.json, credentials, recordings, or network requests are involved.',
  };
  mkdirSync('logs', { recursive: true });
  const file = 'logs/machine-comparison-' + Date.now() + '.json';
  writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  console.log('Saved comparison report: ' + file);
} catch {
  console.error('Cannot build report. Run from a shim checkout with valid configuration. Private error details withheld.');
  process.exitCode = 1;
}
'@
        $comparisonCode | & node --input-type=module
        if ($LASTEXITCODE -ne 0) { throw 'Node could not create the comparison report.' }
    } finally {
        Pop-Location
    }
    Read-Host 'Press Enter to close' | Out-Null
} catch {
    Write-Host ('Comparison failed: ' + $_.Exception.Message) -ForegroundColor Red
    Read-Host 'Press Enter to close' | Out-Null
    exit 1
}
