import { describe, expect, test } from "bun:test";
import { isPublicAddress, parseIPv6 } from "../src/address";

const PRIVATE = [
  "127.0.0.1", "127.255.255.254", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1",
  "100.64.0.1", "100.100.100.100", "100.127.255.255", // CGNAT / Tailscale
  "169.254.169.254", // cloud metadata
  "0.0.0.0", "224.0.0.1", "239.255.255.250", "255.255.255.255", "240.0.0.1",
  "192.0.2.1", "198.51.100.1", "203.0.113.1", "198.18.0.1", "192.0.0.8",
  "::", "::1", "fe80::1", "fe80::1%eth0", "fc00::1", "fd7a:115c:a1e0::1", // ULA incl. Tailscale v6
  "ff02::1", "fec0::1",
  "::ffff:10.0.0.1", "::ffff:127.0.0.1", "::ffff:a00:1", // IPv4-mapped
  "64:ff9b::a00:1", "64:ff9b::127.0.0.1", "64:ff9b::7f00:1", // NAT64 of private
  "2001:db8::1", "2001::1", "2002:a00:1::1", "100::1",
  "not-an-ip", "", "1.2.3", "1.2.3.4.5", "01.2.3.4", "256.1.1.1",
];
const PUBLIC = [
  "1.1.1.1", "8.8.8.8", "93.184.215.14", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1",
  "2606:4700:4700::1111", "2a00:1450:4001:80b::200e",
  "::ffff:8.8.8.8", "64:ff9b::808:808", // embedded public IPv4
];

describe("isPublicAddress", () => {
  for (const ip of PRIVATE) test(`refuses ${JSON.stringify(ip)}`, () => expect(isPublicAddress(ip)).toBe(false));
  for (const ip of PUBLIC) test(`allows ${ip}`, () => expect(isPublicAddress(ip)).toBe(true));
});

describe("parseIPv6", () => {
  test("expands ::", () => expect(parseIPv6("::1")).toBe(1n));
  test("rejects two ::", () => expect(parseIPv6("1::2::3")).toBeNull());
  test("rejects 9 groups", () => expect(parseIPv6("1:2:3:4:5:6:7:8:9")).toBeNull());
  test("rejects bad hextet", () => expect(parseIPv6("::g")).toBeNull());
  test("dotted tail", () => expect(parseIPv6("::ffff:1.2.3.4")).toBe(0xffff01020304n));
});
