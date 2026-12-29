import { readMacaroonClaims } from '../../src/services/macaroon.js';
import { buildMacaroon, PAYMENT_HASH, VERIFICATION_ID } from '../helpers.js';

// Created with the jmacaroons library, test key, not a credential for anything.
const JMACAROONS_FIXTURE =
  'MDAyNWxvY2F0aW9uIGh0dHBzOi8vYXBpLmV4YW1wbGUuY29tCjAwNTBpZGVudGlmaWVyIGFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWIKMDAzYWNpZCByZXF1ZXN0X2lkID0gMTExMTExMTEtMjIyMi00MzMzLTg0NDQtNTU1NTU1NTU1NTU1CjAwNThjaWQgcGF5bWVudF9oYXNoID0gYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYgowMDE1Y2lkIGFtb3VudCA9IDgwMAowMDJmc2lnbmF0dXJlIGVDS5YHJsXL5diPiwQ9_7J5XG_VACVv7Gbe3sCo9_IgCg';

describe('readMacaroonClaims', () => {
  it('reads a macaroon written by jmacaroons', () => {
    expect(readMacaroonClaims(JMACAROONS_FIXTURE)).toEqual({
      paymentHash: 'ab'.repeat(32),
      requestId: VERIFICATION_ID,
    });
  });

  it('reads the test fixture the other tests rely on', () => {
    expect(readMacaroonClaims(buildMacaroon())).toEqual({ paymentHash: PAYMENT_HASH, requestId: VERIFICATION_ID });
  });

  it.each([
    ['empty', ''],
    ['not a macaroon', 'mac-456'],
    ['zero-length packet', Buffer.from('0000').toString('base64')],
    ['length past the end', Buffer.from('ffffidentifier x\n').toString('base64')],
    ['identifier that is not a hash', buildMacaroon('hello')],
    ['truncated', JMACAROONS_FIXTURE.slice(0, 100)],
  ])('rejects a macaroon that is %s', (_name, macaroon) => {
    expect(() => readMacaroonClaims(macaroon)).toThrow();
  });

  it('rejects a macaroon that names two requests', () => {
    const twice = Buffer.concat([Buffer.from(buildMacaroon(), 'base64'), Buffer.from('0014cid request_id = x\n')]);
    twice.write('0018', twice.length - 23, 'latin1');
    expect(() => readMacaroonClaims(twice.toString('base64'))).toThrow();
  });
});
