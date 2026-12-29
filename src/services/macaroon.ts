/**
 * Reads the payment hash and request ID that an L402 macaroon commits to.
 * The signature cannot be checked here (only the issuer holds the key); the values are compared
 * with the invoice so that a payment always buys the credential it was made for.
 */

export interface MacaroonClaims {
  /** Lowercase hex. */
  paymentHash: string;
  requestId: string;
}

const LENGTH_DIGITS = 4;

/** Split a V1 binary macaroon (base64) into its `key value` packets. */
function readPackets(macaroon: string): Array<[key: string, value: string]> {
  // Node's base64 decoder accepts both the standard and the URL-safe alphabet.
  const bytes = Buffer.from(macaroon, 'base64');
  const packets: Array<[string, string]> = [];
  let offset = 0;
  while (offset < bytes.length) {
    const lengthHex = bytes.toString('latin1', offset, offset + LENGTH_DIGITS);
    const length = /^[0-9a-f]{4}$/i.test(lengthHex) ? parseInt(lengthHex, 16) : 0;
    if (length <= LENGTH_DIGITS || offset + length > bytes.length) {
      throw new Error('Malformed macaroon');
    }
    const packet = bytes.toString('latin1', offset + LENGTH_DIGITS, offset + length);
    const separator = packet.indexOf(' ');
    if (separator < 1 || !packet.endsWith('\n')) throw new Error('Malformed macaroon');
    packets.push([packet.slice(0, separator), packet.slice(separator + 1, -1)]);
    offset += length;
  }
  return packets;
}

export function readMacaroonClaims(macaroon: string): MacaroonClaims {
  const packets = readPackets(macaroon);
  const identifiers = packets.filter(([key]) => key === 'identifier').map(([, value]) => value);
  const requestIds = packets
    .filter(([key, value]) => key === 'cid' && value.startsWith('request_id = '))
    .map(([, value]) => value.slice('request_id = '.length));

  if (identifiers.length !== 1 || !/^[0-9a-f]{64}$/i.test(identifiers[0])) {
    throw new Error('Macaroon does not identify a payment hash');
  }
  if (requestIds.length !== 1) {
    throw new Error('Macaroon does not name exactly one request');
  }
  return { paymentHash: identifiers[0].toLowerCase(), requestId: requestIds[0].toLowerCase() };
}
