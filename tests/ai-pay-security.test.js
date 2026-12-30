"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  SESSION_TTL_MS,
  createSessionRecord,
  readLiveSession,
  createRateLimiter,
  tokenFromCookieHeader
} = require("../lib/ai-pay-security");

test("session records expire after the configured lifetime", () => {
  const now = 1_000_000;
  const record = createSessionRecord({ username: "agent1", role: "agent" }, now);
  assert.equal(record.expiresAt, now + SESSION_TTL_MS);
  const sessions = new Map([["token", record]]);
  assert.equal(readLiveSession(sessions, "token", now + SESSION_TTL_MS - 1).username, "agent1");
  assert.equal(readLiveSession(sessions, "token", now + SESSION_TTL_MS), null);
  assert.equal(sessions.has("token"), false);
});

test("legacy sessions receive a bounded expiry on first use", () => {
  const sessions = new Map([["legacy", { username: "student", role: "student" }]]);
  const record = readLiveSession(sessions, "legacy", 50_000);
  assert.equal(record.expiresAt, 50_000 + SESSION_TTL_MS);
});

test("expired sessions are rejected and removed", () => {
  const sessions = new Map([["old", { username: "admin", expiresAt: 99 }]]);
  assert.equal(readLiveSession(sessions, "old", 100), null);
  assert.equal(sessions.has("old"), false);
});

test("rate limiter allows the configured number and blocks the next attempt", () => {
  let now = 10_000;
  const limiter = createRateLimiter({ windowMs: 1_000, max: 2, now: () => now });
  assert.equal(limiter.check("ip").allowed, true);
  assert.equal(limiter.check("ip").allowed, true);
  const blocked = limiter.check("ip");
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0);
  now += 1_001;
  assert.equal(limiter.check("ip").allowed, true);
});

test("rate limits are isolated by key", () => {
  const limiter = createRateLimiter({ windowMs: 1_000, max: 1, now: () => 10 });
  assert.equal(limiter.check("first").allowed, true);
  assert.equal(limiter.check("second").allowed, true);
  assert.equal(limiter.check("first").allowed, false);
});

test("session cookie parser accepts only a 64-character hex token", () => {
  const token = "a".repeat(64);
  assert.equal(tokenFromCookieHeader("other=x; coc_session=" + token), token);
  assert.equal(tokenFromCookieHeader("coc_session=not-a-token"), null);
  assert.equal(tokenFromCookieHeader(""), null);
});
