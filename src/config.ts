/**
 * Environment variable parsing and validation.
 * Throws a descriptive error on startup if required variables are missing or unsafe.
 */

import * as os from 'node:os';
import * as path from 'node:path';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Spending limits that apply when the operator sets none. */
export const DEFAULT_MAX_SATS_PER_REQUEST = 10_000;
export const DEFAULT_MAX_SATS_PER_DAY = 50_000;

export interface Config {
  askahumanApiUrl: string;
  lndRestUrl: string;
  lndMacaroonHex: string;
  lndTlsCertPath?: string;
  logLevel: LogLevel;
  agentId: string;
  /** Most that one ask_human call may spend, routing fees included. */
  maxSatsPerRequest: number;
  /** Most that may be spent in any rolling 24 hours, routing fees included. */
  maxSatsPerDay: number;
  /** Node public keys that may be paid (lowercase hex). Empty means any payee. */
  allowedPayees: string[];
  /** Hosts that callbackUrl may point to (lowercase). Empty means any https host. */
  allowedCallbackHosts: string[];
  /** Directory that holds the payment credentials. */
  dataDir: string;
}

function requireEnv(name: string): string {
  const value = optionalEnv(name);
  if (value === undefined) {
    throw new Error(
      `Missing required environment variable: ${name}. ` +
        `See .env.example for configuration reference.`,
    );
  }
  return value;
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * Both URLs carry secrets, so plain http is accepted for loopback addresses only.
 * Returned in one spelling, because stored payments are matched on these URLs.
 */
function requireSecureUrl(name: string): string {
  const value = requireEnv(name);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL.`);
  }
  if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname))) {
    return url.href.replace(/\/+$/, '');
  }
  throw new Error(
    `${name} must use https://. Plain http:// is accepted for loopback addresses only, because this connection carries secrets.`,
  );
}

function satsEnv(name: string, defaultValue: number): number {
  const value = optionalEnv(name);
  if (value === undefined) return defaultValue;
  const sats = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(sats) || sats <= 0) {
    throw new Error(`${name} must be a positive whole number of sats.`);
  }
  return sats;
}

function listEnv(name: string): string[] {
  return (optionalEnv(name) ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
}

function payeesEnv(name: string): string[] {
  const payees = listEnv(name);
  if (payees.some((payee) => !/^0[23][0-9a-f]{64}$/.test(payee))) {
    throw new Error(`${name} must be a comma-separated list of node public keys (66 hex characters each).`);
  }
  return payees;
}

/** MCP hosts do not expand "~" in environment values, and each starts in its own directory. */
function dataDirEnv(name: string): string {
  const dir = (optionalEnv(name) ?? '~/.askahuman-mcp').replace(/^~(?=$|[/\\])/, os.homedir());
  if (!path.isAbsolute(dir)) throw new Error(`${name} must be an absolute path.`);
  return dir;
}

function logLevelEnv(): LogLevel {
  const value = optionalEnv('LOG_LEVEL')?.toLowerCase() ?? 'info';
  const level = LOG_LEVELS.find((candidate) => candidate === value);
  if (!level) {
    console.warn(`[Config] Unknown LOG_LEVEL, using info. Valid values: ${LOG_LEVELS.join(', ')}.`);
  }
  return level ?? 'info';
}

export function loadConfig(): Config {
  return {
    askahumanApiUrl: requireSecureUrl('ASKAHUMAN_API_URL'),
    lndRestUrl: requireSecureUrl('LND_REST_URL'),
    lndMacaroonHex: requireEnv('LND_MACAROON_HEX'),
    lndTlsCertPath: optionalEnv('LND_TLS_CERT_PATH'),
    logLevel: logLevelEnv(),
    // Optional: set a stable agent identity for attribution, rate limiting, and audit on the server.
    // Defaults to "askahuman-mcp-agent" if not set — all MCP clients share the same bucket by default.
    agentId: optionalEnv('ASKAHUMAN_AGENT_ID') ?? 'askahuman-mcp-agent',
    maxSatsPerRequest: satsEnv('ASKAHUMAN_MAX_SATS_PER_REQUEST', DEFAULT_MAX_SATS_PER_REQUEST),
    maxSatsPerDay: satsEnv('ASKAHUMAN_MAX_SATS_PER_DAY', DEFAULT_MAX_SATS_PER_DAY),
    allowedPayees: payeesEnv('ASKAHUMAN_ALLOWED_PAYEES'),
    allowedCallbackHosts: listEnv('ASKAHUMAN_ALLOWED_CALLBACK_HOSTS'),
    dataDir: dataDirEnv('ASKAHUMAN_DATA_DIR'),
  };
}
