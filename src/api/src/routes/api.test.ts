import express from "express";
import { createServer, request as httpRequest } from "node:http";
import { Duplex, Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readConfig } from "../config";
import type { Jobs } from "../services/jobs";
import { api } from "./api";

const fake = vi.hoisted(() => ({ mustJob: vi.fn(), allItems: vi.fn(), getItem: vi.fn(), output: vi.fn(), listItems: vi.fn(), listJobs: vi.fn() }));
vi.mock("../services/store", () => fake);
vi.mock("../services/azure", () => ({ requireAzure: () => { throw new Error("Live Azure call in offline test"); } }));

const id = "ec1e9603-a3f0-4ccc-82ea-28e814b8c406";
const attemptBlob = `jobs/${id}/${id}-attempt02.png`;
const sockets = new Set<Duplex>();
beforeEach(() => vi.resetAllMocks());
afterEach(() => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
});

function socketPair() {
  const make = (other: () => Duplex) => {
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) { other().push(Buffer.from(chunk)); done(); },
      final(done) { other().push(null); done(); },
      destroy(error, done) { if (!other().destroyed) other().push(null); done(error); },
    });
    return Object.assign(socket, {
      remoteAddress: "127.0.0.1",
      setTimeout: () => socket, setNoDelay: () => socket, setKeepAlive: () => socket,
    });
  };
  const client: Duplex = make(() => server);
  const server = make(() => client);
  sockets.add(client).add(server);
  return { client, server };
}

async function mount(env: NodeJS.ProcessEnv) {
  const app = express();
  app.use(express.json());
  app.use("/api", api(readConfig(env), {} as Jobs));
  const listener = createServer(app);
  return (path: string, init?: { headers?: Record<string, string>; body?: string; method?: string }) => new Promise<Response>((resolve, reject) => {
    const { client, server } = socketPair();
    listener.emit("connection", server);
    const request = httpRequest({
      path: `/api${path}`, method: init?.method,
      headers: { ...init?.headers, ...(init?.body && { "Content-Length": Buffer.byteLength(init.body) }), Connection: "close" },
      signal: AbortSignal.timeout(3000), createConnection: () => client,
    }, response => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) headers.set(name, String(value));
      resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status: response.statusCode, headers }));
    });
    request.on("error", reject);
    request.end(init?.body);
  });
}
const key = { "X-SpotForge-Proxy-Key": "key" };
const unlock = (pin: string, headers: Record<string, string> = {}) => ({
  method: "POST", body: JSON.stringify({ pin }), headers: { "Content-Type": "application/json", ...headers },
});

it("protects config in PIN mode and requires both bearer and configured proxy key", async () => {
  const request = await mount({ LAB_PIN: "pin", AUTH_SECRET: "signing key", PROXY_SHARED_SECRET: "key" });
  expect((await request("/health")).status).toBe(200);
  expect((await request("/config")).status).toBe(401);
  expect((await request("/auth/unlock", unlock("pin"))).status).toBe(401);
  const success = await request("/auth/unlock", unlock("pin", key));
  expect(success.status).toBe(200);
  const auth = { Authorization: `Bearer ${(await success.json()).token}` };
  expect((await request("/config", { headers: auth })).status).toBe(401);
  expect((await request("/config", { headers: { ...auth, ...key } })).status).toBe(200);
});

it("rejects EasyAuth principal spoofing without the shared proxy key", async () => {
  const request = await mount({ AUTH_MODE: "easyauth", PROXY_SHARED_SECRET: "key" });
  const principal = { "X-MS-CLIENT-PRINCIPAL-NAME": "attendee@example.invalid" };
  expect((await request("/config", { headers: principal })).status).toBe(401);
  expect((await request("/config", { headers: key })).status).toBe(401);
  expect((await request("/config", { headers: { ...principal, ...key } })).status).toBe(200);
});

it("throttles by the authenticated proxy's client IP, otherwise the socket IP", async () => {
  const request = await mount({ LAB_PIN: "pin", AUTH_SECRET: "signing key", PROXY_SHARED_SECRET: "key" });
  const client = (ip: string) => ({ "X-SpotForge-Client-IP": ip, "X-Real-IP": "192.0.2.1" });
  for (let i = 0; i < 5; i++) {
    expect((await request("/auth/unlock", unlock("wrong", { ...client("192.0.2.2"), ...key }))).status).toBe(401);
    expect((await request("/auth/unlock", unlock("pin", client(`192.0.2.${10 + i}`)))).status).toBe(401);
  }
  expect((await request("/auth/unlock", unlock("pin", { ...client("192.0.2.2"), ...key }))).status).toBe(429);
  expect((await request("/auth/unlock", unlock("pin", { ...client("192.0.2.3"), ...key }))).status).toBe(200);
  expect((await request("/auth/unlock", unlock("pin", client("192.0.2.99")))).status).toBe(429);
});

it.each([["image/png", "image/png"], ["text/html", "application/octet-stream"]])(
  "serves stored %s safely", async (stored, expected) => {
    const request = await mount({ AUTH_MODE: "none" });
    fake.getItem.mockResolvedValue({ outputBlob: attemptBlob, outputContentType: stored });
    fake.output.mockResolvedValue({ readableStreamBody: Readable.from(["sample"]) });
    const response = await request(`/items/${id}/${id}/output`);
    expect(response.headers.get("content-type")).toBe(expected);
    expect(response.headers.get("content-disposition")).toBe("inline");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.text()).toBe("sample");
    expect(fake.output).toHaveBeenCalledExactlyOnceWith(attemptBlob);
  },
);

it("uses the recorded attempt blob for gallery and ZIP; benchmarks do not read blobs", async () => {
  const request = await mount({ AUTH_MODE: "none" });
  const item = { id, jobId: id, status: "completed", outputBlob: attemptBlob };
  fake.mustJob.mockResolvedValue({ id });
  fake.listItems.mockResolvedValue({ items: [item] });
  fake.allItems.mockResolvedValue([item, { id: "missing-output" }]);
  fake.output.mockImplementation(async () => ({ readableStreamBody: Readable.from(["attempt output"]) }));
  fake.listJobs.mockResolvedValue([{ id, status: "completed", selection: { vmSize: "test" }, completedAt: "2026-01-01T00:00:00Z",
    counts: { completed: 1 }, costs: { spotCost: 0.01, systemPoolCost: 0.01 } }]);
  expect(await (await request(`/items?jobId=${id}`)).json()).toMatchObject({ items: [item] });
  expect(await (await request("/benchmarks")).json()).toMatchObject([{ jobId: id, items: 1 }]);
  expect(fake.output).not.toHaveBeenCalled();
  const archive = Buffer.from(await (await request(`/jobs/${id}/export`)).arrayBuffer());
  expect(archive.includes(Buffer.from(`outputs/${id}-attempt02.png`))).toBe(true);
  expect(archive.includes(Buffer.from("manifest.jsonl"))).toBe(true);
  expect(fake.output).toHaveBeenCalledExactlyOnceWith(attemptBlob);
});

it("terminates a partially streamed ZIP when a blob stream fails and does not fetch later entries", async () => {
  const request = await mount({ AUTH_MODE: "none" });
  fake.mustJob.mockResolvedValue({ id });
  fake.allItems.mockResolvedValue([{ outputBlob: "first" }, { outputBlob: "broken" }, { outputBlob: "third" }]);
  let fail!: () => void;
  const gate = new Promise<void>(resolve => { fail = resolve; });
  const broken = Readable.from((async function* () {
    yield Buffer.alloc(128);
    await gate;
    throw new Error("Synthetic blob failure");
  })());
  fake.output.mockResolvedValueOnce({ readableStreamBody: Readable.from(["first file"]) })
    .mockResolvedValueOnce({ readableStreamBody: broken });
  try {
    const response = await request(`/jobs/${id}/export`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    fail();
    await expect(response.arrayBuffer()).rejects.toThrow();
    expect(fake.output.mock.calls).toEqual([["first"], ["broken"]]);
    expect(broken.destroyed).toBe(true);
  } finally { fail(); }
});
