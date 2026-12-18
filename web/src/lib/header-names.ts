// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Starts a header value that is percent-encoded UTF-8, as RFC 8187 writes an ext-value. */
const ENCODED = "UTF-8''";

/** name percent-encoded as RFC 8187 writes it: encodeURIComponent leaves ! ' ( ) * as they are, which an ext-value doesn't. */
function encode(name: string): string {
  return encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Whether name starts like an encoded value, so that it would be decoded as one. */
function startsEncoded(name: string): boolean {
  return name.toLowerCase().startsWith(ENCODED.toLowerCase());
}

/** Whether name can go in a header as it is: printable ASCII, no spaces at its ends, and not starting like an encoded value. */
function sendsAsIs(name: string): boolean {
  return /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(name) && !startsEncoded(name);
}

/**
 * name as a header value. Browsers send only Latin-1 in a header and refuse
 * anything else, and a Latin-1 letter goes as one byte, not the name's
 * UTF-8; so a name outside printable ASCII (a cluster called 本番 or
 * café-prod), or with spaces at its ends, goes percent-encoded after
 * UTF-8'', which the server decodes (internal/middleware: HeaderName).
 */
export function headerName(name: string): string {
  return sendsAsIs(name) ? name : ENCODED + encode(name);
}

/**
 * names as one comma-separated header value. Encoded, each name is, so a
 * comma in one goes as %2C (internal/middleware: HeaderNames).
 */
export function headerNames(names: readonly string[]): string {
  return names.every((n) => sendsAsIs(n) && !n.includes(",")) ? names.join(",") : ENCODED + names.map(encode).join(",");
}

/**
 * name as one value of a URL parameter the server reads as a comma-separated
 * list, as it does asGroup on a socket: as it is, since a URL carries any
 * name, unless it has a comma in it or starts like an encoded value.
 */
export function listParamName(name: string): string {
  return name.includes(",") || startsEncoded(name) ? ENCODED + encode(name) : name;
}
