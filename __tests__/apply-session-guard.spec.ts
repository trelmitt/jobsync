const { launch, lookup } = vi.hoisted(() => ({ launch: vi.fn(), lookup: vi.fn() }));
vi.mock("playwright-core", () => ({ chromium: { launch } }));
vi.mock("node:dns/promises", () => ({ lookup, default: { lookup } }));
vi.mock("@/lib/db", () => ({ default: {} }));

import { closeLiveSession, openLiveSession } from "@/lib/apply/session";

type RouteHandler = (route: unknown) => Promise<void>;
type SocketHandler = (ws: unknown) => Promise<void>;

const context = {
  route: vi.fn<(pattern: unknown, handler: RouteHandler) => Promise<void>>(),
  routeWebSocket: vi.fn<(pattern: unknown, handler: SocketHandler) => Promise<void>>(),
  newPage: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
};
const newContext = vi.fn().mockResolvedValue(context);

beforeEach(async () => {
  vi.clearAllMocks();
  launch.mockResolvedValue({ newContext });
  delete (globalThis as Record<string, unknown>).applyBrowserGlobal;
  await openLiveSession("s1", 60_000);
});

afterEach(() => closeLiveSession("s1"));

describe("openLiveSession", () => {
  it("launches Chromium with its sandbox on", () => {
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ chromiumSandbox: true }));
  });

  it("blocks service workers", () => {
    expect(newContext).toHaveBeenCalledWith({ serviceWorkers: "block" });
  });

  it("guards requests before the page opens", async () => {
    expect(context.route.mock.invocationCallOrder[0]).toBeLessThan(
      context.newPage.mock.invocationCallOrder[0],
    );
    const [pattern, handler] = context.route.mock.calls[0];
    expect(pattern).toBe("**/*");
    const visit = async (url: string) => {
      const route = { request: () => ({ url: () => url }), abort: vi.fn(), fallback: vi.fn() };
      await handler(route);
      return route;
    };

    const blocked = await visit("http://127.0.0.1:11434/");
    expect(blocked.abort).toHaveBeenCalledWith("blockedbyclient");
    expect(blocked.fallback).not.toHaveBeenCalled();

    const allowed = await visit("https://8.8.8.8/");
    expect(allowed.fallback).toHaveBeenCalled();
    expect(allowed.abort).not.toHaveBeenCalled();
  });

  it("guards WebSockets", async () => {
    const [, handler] = context.routeWebSocket.mock.calls[0];
    const open = async (url: string) => {
      const ws = { url: () => url, close: vi.fn(), connectToServer: vi.fn() };
      await handler(ws);
      return ws;
    };

    const blocked = await open("ws://127.0.0.1:11434/");
    expect(blocked.close).toHaveBeenCalled();
    expect(blocked.connectToServer).not.toHaveBeenCalled();

    const allowed = await open("wss://8.8.8.8/");
    expect(allowed.connectToServer).toHaveBeenCalled();
    expect(allowed.close).not.toHaveBeenCalled();
  });
});
