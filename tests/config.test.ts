import * as os from 'node:os';
import * as path from 'node:path';
import { loadConfig } from '../src/config.js';
import { configureLogging } from '../src/logger.js';

const VALID = {
  ASKAHUMAN_API_URL: 'https://api.example.com',
  LND_REST_URL: 'https://lnd.example.com:8080',
  LND_MACAROON_HEX: 'deadbeef',
};

describe('loadConfig', () => {
  const originalEnv = process.env;
  const load = (overrides: Record<string, string | undefined> = {}) => {
    process.env = { ...VALID, ...overrides } as NodeJS.ProcessEnv;
    return loadConfig();
  };

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it('applies spending limits by default', () => {
    expect(load()).toMatchObject({
      maxSatsPerRequest: 10_000,
      maxSatsPerDay: 50_000,
      allowedPayees: [],
      allowedCallbackHosts: [],
      logLevel: 'info',
      agentId: 'askahuman-mcp-agent',
      dataDir: expect.stringContaining('.askahuman-mcp'),
    });
  });

  it('reads the optional settings', () => {
    const payee = '03' + 'AB'.repeat(32);
    expect(
      load({
        ASKAHUMAN_MAX_SATS_PER_REQUEST: '500',
        ASKAHUMAN_MAX_SATS_PER_DAY: '2000',
        ASKAHUMAN_ALLOWED_PAYEES: ` ${payee} , `,
        ASKAHUMAN_ALLOWED_CALLBACK_HOSTS: 'Hooks.example.com,other.example.com',
        ASKAHUMAN_DATA_DIR: '/data',
        LOG_LEVEL: 'DEBUG',
      }),
    ).toMatchObject({
      maxSatsPerRequest: 500,
      maxSatsPerDay: 2000,
      allowedPayees: [payee.toLowerCase()],
      allowedCallbackHosts: ['hooks.example.com', 'other.example.com'],
      dataDir: '/data',
      logLevel: 'debug',
    });
  });

  it('gives every spelling of a URL the same value', () => {
    const urls = { ASKAHUMAN_API_URL: 'https://API.example.com/', LND_REST_URL: 'https://localhost:8080//' };
    expect(load(urls)).toMatchObject({ askahumanApiUrl: 'https://api.example.com', lndRestUrl: 'https://localhost:8080' });
  });

  it('expands ~ in the data directory and refuses a relative path', () => {
    expect(load({ ASKAHUMAN_DATA_DIR: '~/store' }).dataDir).toBe(path.join(os.homedir(), 'store'));
    expect(() => load({ ASKAHUMAN_DATA_DIR: 'store' })).toThrow('absolute path');
  });

  it.each(['ASKAHUMAN_API_URL', 'LND_REST_URL', 'LND_MACAROON_HEX'])('requires %s', (name) => {
    expect(() => load({ [name]: ' ' })).toThrow(name);
  });

  it.each(['ASKAHUMAN_API_URL', 'LND_REST_URL'])('refuses plain http for %s', (name) => {
    for (const url of ['http://192.168.1.5:8080', 'http://127.0.0.1.example.com', 'http://localhost.example.com', 'ftp://localhost']) {
      expect(() => load({ [name]: url })).toThrow('must use https://');
    }
    expect(() => load({ [name]: 'not a url' })).toThrow('not a valid URL');
  });

  it.each(['http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080'])('accepts loopback %s', (url) => {
    expect(load({ LND_REST_URL: url }).lndRestUrl).toBe(url);
  });

  it.each(['0', '-5', '1.5', 'lots', '1e9', '99999999999999999999'])('refuses the limit %s', (value) => {
    expect(() => load({ ASKAHUMAN_MAX_SATS_PER_DAY: value })).toThrow('ASKAHUMAN_MAX_SATS_PER_DAY');
  });

  it('refuses malformed payees instead of ignoring them', () => {
    expect(() => load({ ASKAHUMAN_ALLOWED_PAYEES: 'abc' })).toThrow('ASKAHUMAN_ALLOWED_PAYEES');
  });

  it('falls back to info on an unknown LOG_LEVEL', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(load({ LOG_LEVEL: 'verbose' }).logLevel).toBe('info');
    expect(warn).toHaveBeenCalled();
  });
});

describe('configureLogging', () => {
  const original = { ...console };
  afterEach(() => {
    Object.assign(console, original);
    jest.restoreAllMocks();
  });

  it('writes messages at or above the level to stderr and never to stdout', () => {
    const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    const stdout = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    configureLogging('warn');
    console.debug('a');
    console.log('b');
    console.info('c');
    console.warn('d', 1);
    console.error('e');
    expect(stderr.mock.calls.map(([text]) => text)).toEqual(['[warn] d 1\n', '[error] e\n']);
    expect(stdout).not.toHaveBeenCalled();
  });
});
