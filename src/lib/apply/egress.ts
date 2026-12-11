import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { BrowserContext } from "playwright-core";

// The apply browser loads arbitrary third-party job pages, but the container
// can also reach the host (Ollama, macengine via host.docker.internal) and the
// tailnet. Keep those pages from turning the browser into a pivot onto them:
// any request we intercept to a loopback, private, link-local or CGNAT
// (Tailscale) address, or to an internal-only hostname, is aborted.
//
// This is best-effort, not a boundary. Known ways past it:
// - Redirects: playwright-core 1.49 never routes a redirected request, so only
//   the first URL of a chain is checked. Fulfilling a validated 3xx from the
//   handler wouldn't help: the hop it triggers isn't routed either. Routing
//   also makes Playwright answer CORS preflights itself, so a redirected
//   request can carry methods and headers the browser would have stopped.
// - Speculation-rules prefetch isn't routed.
// - Workers: routeWebSocket doesn't reach WebSockets in any worker, and a
//   SharedWorker's fetches aren't routed either.
// - WebSocket mock: a page can call the mock's own connect method.
// - Sandboxed iframes: a request sent as the frame loads can beat the route.
// - DNS rebinding: Chromium resolves the name again after we check it.
// Closing them needs filtering outside Playwright (a proxy or firewall).

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "host.docker.internal",
  "gateway.docker.internal",
]);
const BLOCKED_SUFFIXES = [".localhost", ".internal", ".local", ".ts.net"];

const PRIVATE_V4: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT, used by Tailscale
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3], // multicast + reserved
];

const PRIVATE_V6: Array<[string, number]> = [
  ["::", 96], // unspecified, loopback and deprecated IPv4-compatible
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
];

const privateAddresses = new BlockList();
for (const [base, bits] of PRIVATE_V4) {
  privateAddresses.addSubnet(base, bits, "ipv4");
  // The same range as IPv4-mapped and NAT64 IPv6.
  privateAddresses.addSubnet(`::ffff:${base}`, 96 + bits, "ipv6");
  privateAddresses.addSubnet(`64:ff9b::${base}`, 96 + bits, "ipv6");
}
for (const [base, bits] of PRIVATE_V6) {
  privateAddresses.addSubnet(base, bits, "ipv6");
}

export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip);
  if (!family) return false;
  return privateAddresses.check(ip, family === 4 ? "ipv4" : "ipv6");
}

export async function isBlockedUrl(url: string): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
    return false;
  }
  const host = parsed.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return true;
  }
  if (isIP(host)) return isPrivateAddress(host);
  try {
    const addresses = await lookup(parsed.hostname, { all: true });
    return addresses.some(({ address }) => isPrivateAddress(address));
  } catch {
    // Fail closed: Chromium may resolve a name that we couldn't.
    return true;
  }
}

export async function guardEgress(context: BrowserContext): Promise<void> {
  await context.route("**/*", async (route) => {
    if (await isBlockedUrl(route.request().url())) {
      await route.abort("blockedbyclient");
    } else {
      await route.fallback();
    }
  });
  await context.routeWebSocket(/.*/, async (ws) => {
    if (await isBlockedUrl(ws.url())) {
      await ws.close();
    } else {
      ws.connectToServer();
    }
  });
}
