import { createHash, createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { Request, RequestHandler } from "express";
import type { Config } from "../config";

const digest = (value: string) => createHash("sha256").update(value).digest();
export const safeEqual = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

export function issueToken(secret: string, now = Date.now()) {
  const exp = now + 12 * 60 * 60 * 1000;
  const body = Buffer.from(JSON.stringify({ exp, nonce: randomBytes(16).toString("hex") })).toString("base64url");
  return { token: `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`, expiresAt: new Date(exp).toISOString() };
}

export function verifyToken(token: string, secret: string, now = Date.now()): boolean {
  if (!/^[\w-]{1,256}\.[\w-]{43}$/.test(token)) return false;
  const [body, signature] = token.split(".");
  if (!safeEqual(signature, createHmac("sha256", secret).update(body).digest("base64url"))) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(body, "base64url").toString());
    return Number.isSafeInteger(exp) && exp > now;
  } catch { return false; }
}

export function createThrottle() {
  const attempts = new Map<string, number[]>();
  let nextSweep = 0;
  return (ip: string, now = Date.now()) => {
    const cutoff = now - 60_000;
    if (now >= nextSweep) {
      for (const [key, history] of attempts) if (history.at(-1)! <= cutoff) attempts.delete(key);
      nextSweep = now + 60_000;
    }
    const history = (attempts.get(ip) ?? []).filter(t => t > cutoff);
    if (history.length >= 5 || (!attempts.has(ip) && attempts.size >= 50_000)) return false;
    attempts.set(ip, [...history, now]);
    return true;
  };
}

export function authHandlers(config: Config["auth"]) {
  const throttle = createThrottle();
  const trustedProxy = (req: Request) => {
    const key = req.get("X-SpotForge-Proxy-Key");
    return !!key && !!config.proxyKey && safeEqual(key, config.proxyKey);
  };
  const statusOf = (req: Request) => {
    const mode = config.mode;
    if (mode === "none") return { mode, authenticated: true };
    if (mode === "pin") {
      const bearer = req.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
      return { mode, authenticated: (!config.proxyKey || trustedProxy(req)) && !!bearer && verifyToken(bearer, config.secret!) };
    }
    const user = req.get("X-MS-CLIENT-PRINCIPAL-NAME");
    const authenticated = trustedProxy(req) && !!user;
    return { mode, authenticated, ...(authenticated && { user }) };
  };
  const requireAuth: RequestHandler = (req, res, next) => {
    if (!statusOf(req).authenticated) { res.status(401).json({ error: "Authentication required" }); return; }
    next();
  };
  const status: RequestHandler = (req, res) => { res.json(statusOf(req)); };
  const unlock: RequestHandler = (req, res) => {
    if (config.mode !== "pin") { res.status(400).json({ error: "PIN authentication is disabled" }); return; }
    const proxied = trustedProxy(req);
    const clientIp = req.get("X-SpotForge-Client-IP");
    const ip = proxied && clientIp && isIP(clientIp) ? clientIp : req.socket.remoteAddress ?? "unknown";
    if (!throttle(ip)) {
      res.set("Retry-After", "60").status(429).json({ error: "Too many unlock attempts" }); return;
    }
    if (config.proxyKey && !proxied) { res.status(401).json({ error: "Authentication required" }); return; }
    if (typeof req.body?.pin !== "string" || !safeEqual(req.body.pin, config.pin!)) {
      res.status(401).json({ error: "Incorrect PIN" }); return;
    }
    res.json(issueToken(config.secret!));
  };
  return { status, unlock, requireAuth };
}
