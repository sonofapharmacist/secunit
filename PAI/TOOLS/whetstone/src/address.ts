/**
 * Is an IP address on the public internet? Everything else (loopback, private, CGNAT/Tailscale, link-local,
 * multicast, documentation, benchmarking, reserved) is refused. IPv4 embedded in IPv6 (mapped, NAT64,
 * 6to4) is unwrapped and checked as IPv4.
 *
 * Allow-by-range, not deny-by-range, for IPv6: only 2000::/3 (global unicast) can pass at all.
 */

type Cidr = [bigint, number];

const V4_DENY: Cidr[] = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
  "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
].map((c) => cidr(c, 32));

const V6_GLOBAL: Cidr = cidr("2000::/3", 128);
const V6_DENY: Cidr[] = [
  "2001::/23", // IETF special-purpose, includes Teredo 2001::/32
  "2001:db8::/32", // documentation
  "2002::/16", // 6to4: embedded IPv4 is checked separately below, the tunnel itself is refused
  "3fff::/20", // documentation (RFC 9637)
].map((c) => cidr(c, 128));
const V6_MAPPED: Cidr = cidr("::ffff:0:0/96", 128);
const V6_NAT64: Cidr = cidr("64:ff9b::/96", 128);

function cidr(text: string, bits: number): Cidr {
  const [addr, len] = text.split("/") as [string, string];
  const value = bits === 32 ? parseIPv4(addr) : parseIPv6(addr);
  if (value === null) throw new Error(`bad CIDR ${text}`);
  return [value, Number(len)];
}

function inCidr(value: bigint, [base, len]: Cidr, bits: number): boolean {
  const shift = BigInt(bits - len);
  return value >> shift === base >> shift;
}

/** Strict dotted-quad only: DNS answers and normalized URL hosts are always in this form. */
export function parseIPv4(text: string): bigint | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

export function parseIPv6(input: string): bigint | null {
  let text = input.replace(/^\[|\]$/g, "").split("%")[0]!; // brackets, zone id
  if (!text.includes(":")) return null;
  // A trailing dotted IPv4 becomes two hextets.
  const tail = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const v4 = parseIPv4(tail[2]!);
    if (v4 === null) return null;
    text = `${tail[1]}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...rest];
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function publicV4(value: bigint): boolean {
  return !V4_DENY.some((c) => inCidr(value, c, 32));
}

export function isPublicAddress(ip: string): boolean {
  const v4 = parseIPv4(ip);
  if (v4 !== null) return publicV4(v4);
  const v6 = parseIPv6(ip);
  if (v6 === null) return false; // not an IP at all: fail closed
  if (inCidr(v6, V6_MAPPED, 128) || inCidr(v6, V6_NAT64, 128)) return publicV4(v6 & 0xffffffffn);
  if (!inCidr(v6, V6_GLOBAL, 128)) return false;
  return !V6_DENY.some((c) => inCidr(v6, c, 128));
}
