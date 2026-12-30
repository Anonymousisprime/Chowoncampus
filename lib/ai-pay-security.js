"use strict";

const crypto = require("node:crypto");

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

function createSessionRecord(account, now = Date.now()) {
  return {
    ...account,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
    lastSeenAt: now
  };
}

function readLiveSession(sessions, token, now = Date.now()) {
  if (!token || !sessions || typeof sessions.get !== "function") return null;
  const session = sessions.get(token);
  if (!session || typeof session !== "object") return null;

  // Legacy sessions receive a bounded lifetime on their first authenticated use.
  if (!Number.isFinite(session.expiresAt)) {
    session.createdAt = now;
    session.expiresAt = now + SESSION_TTL_MS;
  }
  if (session.expiresAt <= now) {
    sessions.delete(token);
    return null;
  }
  session.lastSeenAt = now;
  return session;
}

function createRateLimiter({ windowMs = 60_000, max = 10, keyGenerator, message = "Too many attempts. Please wait and try again.", now = Date.now } = {}) {
  if (!Number.isFinite(windowMs) || windowMs <= 0 || !Number.isInteger(max) || max < 1) {
    throw new TypeError("Rate limiter requires a positive windowMs and integer max.");
  }
  const buckets = new Map();
  let operations = 0;

  function check(key) {
    const currentTime = now();
    const bucketKey = String(key || "unknown");
    const previous = buckets.get(bucketKey) || [];
    const recent = previous.filter(timestamp => currentTime - timestamp < windowMs);
    if (recent.length >= max) {
      buckets.set(bucketKey, recent);
      return { allowed: false, retryAfterMs: Math.max(1, windowMs - (currentTime - recent[0])) };
    }
    recent.push(currentTime);
    buckets.set(bucketKey, recent);

    // Bound memory under random-key traffic and periodically prune expired buckets.
    operations++;
    if (operations % 250 === 0) {
      for (const [storedKey, timestamps] of buckets) {
        if (!timestamps.some(timestamp => currentTime - timestamp < windowMs)) buckets.delete(storedKey);
      }
    }
    if (buckets.size > 10_000) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  function middleware(req, res, next) {
    const key = keyGenerator ? keyGenerator(req) : (req.ip || req.socket?.remoteAddress || "unknown");
    const result = check(key);
    res.setHeader("RateLimit-Limit", String(max));
    res.setHeader("RateLimit-Window", String(Math.ceil(windowMs / 1000)));
    if (!result.allowed) {
      res.setHeader("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
      return res.status(429).json({ error: message });
    }
    next();
  }

  middleware.check = check;
  middleware.reset = () => buckets.clear();
  return middleware;
}

function applySecurityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=()");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", "base-uri 'self'; object-src 'none'; frame-ancestors 'none'");
  if (req.secure || req.headers["x-forwarded-proto"] === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
}


function sameOriginGuard(allowedOrigins = []) {
  const allowlist = new Set((allowedOrigins || []).map(value => {
    try { return new URL(value).origin; } catch { return ""; }
  }).filter(Boolean));

  return function verifyRequestOrigin(req, res, next) {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.headers.origin;
    // Non-browser clients may omit Origin. Browser requests that provide it
    // must be same-origin or explicitly allowlisted.
    if (!origin) return next();
    let normalized;
    try { normalized = new URL(origin).origin; } catch {
      return res.status(403).json({ error: "Request origin is not allowed." });
    }
    const requestOrigin = req.get("host") ? (req.secure ? "https://" : "http://") + req.get("host") : "";
    if (normalized !== requestOrigin && !allowlist.has(normalized)) {
      return res.status(403).json({ error: "Cross-origin state changes are not allowed." });
    }
    next();
  };
}

function tokenFromCookieHeader(cookieHeader) {
  const cookie = String(cookieHeader || "").split(";").map(value => value.trim()).find(value => value.startsWith("coc_session="));
  if (!cookie) return null;
  try {
    const token = decodeURIComponent(cookie.slice("coc_session=".length));
    return /^[a-f0-9]{64}$/i.test(token) ? token : null;
  } catch {
    return null;
  }
}

module.exports = {
  SESSION_TTL_MS,
  createSessionRecord,
  readLiveSession,
  createRateLimiter,
  applySecurityHeaders,
  sameOriginGuard,
  tokenFromCookieHeader
};
