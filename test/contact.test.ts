import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { connect, disconnect, api, seedUser } from "./helpers";
import ContactMessage = require("../models/ContactMessage");
import mailer = require("../utils/mailer");

const { buildContactTeamEmail, buildContactAckEmail } = mailer;

let savedEnv: Record<string, string | undefined>;

// Each request comes from its own visitor IP through the trusted proxy headers,
// exactly like the storefront proxy, so the 5/hour contact limit isn't shared.
if (!process.env.PROXY_SHARED_SECRET) process.env.PROXY_SHARED_SECRET = "test_proxy_secret_0123456789abcdef0123";
let ipCounter = 1;
function nextIp(): Record<string, string> {
  return { "X-Proxy-Secret": process.env.PROXY_SHARED_SECRET as string, "X-Forwarded-For": `10.20.0.${ipCounter++}` };
}

beforeEach(() => {
  savedEnv = { ...process.env };
  // No TRAFFSITE_API_KEY: email stays "not configured", so these tests never call the real API.
  delete process.env.TRAFFSITE_API_KEY;
  process.env.TRAFFSITE_FROM = "orders@allpastels.com";
  process.env.TRAFFSITE_FROM_NAME = "AllPastels";
  process.env.TRAFFSITE_DOMAIN = "allpastels.com";
  process.env.TRAFFSITE_API_URL = "https://api.traffsite.com";
  process.env.FRONTEND_URL = "http://localhost:3000";
  process.env.SUPPORT_EMAIL = "support@example.com";
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
});

test("a) valid post -> 202 and ContactMessage stored", async () => {
  const res = await api("POST", "/api/contact", { headers: nextIp(),
    body: {
      name: "Alice Example",
      email: "alice@example.com",
      topic: "Gifting",
      message: "Hello there, I have a question.",
    },
  });
  assert.equal(res.status, 202);
  assert.equal(res.body.success, true);
  const doc = await ContactMessage.findOne({ email: "alice@example.com" });
  assert.ok(doc);
  assert.equal(doc!.status, "new");
  assert.equal(doc!.topic, "Gifting");
});

test("b) missing/short message -> 400 errors.message", async () => {
  const res = await api("POST", "/api/contact", { headers: nextIp(),
    body: {
      name: "Alice",
      email: "alice2@example.com",
      topic: "Gifting",
      message: "short",
    },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.ok(res.body.errors && res.body.errors.message);
});

test("c) bad email -> 400 errors.email", async () => {
  const res = await api("POST", "/api/contact", { headers: nextIp(),
    body: {
      name: "Alice",
      email: "not-an-email",
      topic: "Gifting",
      message: "Hello there, I have a question.",
    },
  });
  assert.equal(res.status, 400);
  assert.ok(res.body.errors && res.body.errors.email);
});

test("d) topic not in list -> 400", async () => {
  const res = await api("POST", "/api/contact", { headers: nextIp(),
    body: {
      name: "Alice",
      email: "alice3@example.com",
      topic: "Not a topic",
      message: "Hello there, I have a question.",
    },
  });
  assert.equal(res.status, 400);
});

test("e) orderNumber normalized and invalid rejected", async () => {
  const res = await api("POST", "/api/contact", { headers: nextIp(),
    body: {
      name: "Alice",
      email: "alice4@example.com",
      topic: "Gifting",
      message: "Hello there, I have a question.",
      orderNumber: "ap-12345",
    },
  });
  assert.equal(res.status, 202);
  const doc = await ContactMessage.findOne({ email: "alice4@example.com" });
  assert.ok(doc);
  assert.equal(doc!.orderNumber, "AP-12345");

  const res2 = await api("POST", "/api/contact", { headers: nextIp(),
    body: {
      name: "Alice",
      email: "alice5@example.com",
      topic: "Gifting",
      message: "Hello there, I have a question.",
      orderNumber: "AP-12",
    },
  });
  assert.equal(res2.status, 400);
});

test("f) honeypot stores nothing", async () => {
  const before = await ContactMessage.countDocuments();
  const res = await api("POST", "/api/contact", { headers: nextIp(),
    body: {
      name: "Bot",
      email: "bot@example.com",
      topic: "Gifting",
      message: "Hello there, I have a question.",
      website: "x",
    },
  });
  assert.equal(res.status, 202);
  const after = await ContactMessage.countDocuments();
  assert.equal(after, before);
});

test("g) message > 2000 -> 400", async () => {
  const res = await api("POST", "/api/contact", { headers: nextIp(),
    body: {
      name: "Alice",
      email: "alice6@example.com",
      topic: "Gifting",
      message: "a".repeat(2001),
    },
  });
  assert.equal(res.status, 400);
});

test("h) builders escape and truncate", async () => {
  const msg = {
    _id: "abc123",
    name: "Alice Example",
    email: "alice@example.com",
    topic: "Gifting",
    message: "<b>hi</b>",
    orderNumber: null,
    createdAt: new Date(),
  };
  const team = buildContactTeamEmail(msg);
  assert.match(team.html, /&lt;b&gt;/);
  assert.match(team.html, /mailto:/);

  const longMsg = "x".repeat(1000);
  const ack = buildContactAckEmail({ ...msg, message: longMsg });
  assert.ok(ack.html.includes("x".repeat(600)));
  assert.match(ack.html, /…/);
});

test("i) both emails have tagline and footer", async () => {
  const msg = {
    _id: "abc123",
    name: "Alice Example",
    email: "alice@example.com",
    topic: "Gifting",
    message: "Hello",
    orderNumber: null,
    createdAt: new Date(),
  };
  const team = buildContactTeamEmail(msg);
  const ack = buildContactAckEmail(msg);
  for (const b of [team, ack]) {
    assert.match(b.html, /Everyday, elevated\./);
    assert.match(b.html, /Need help\?/);
  }
});

test("j) 6th message from the same visitor IP in an hour -> 429", async () => {
  const sameIp = { "X-Proxy-Secret": process.env.PROXY_SHARED_SECRET as string, "X-Forwarded-For": "10.99.0.1" };
  const body = { name: "Rate Test", email: "rate@example.com", topic: "Gifting", message: "Testing the hourly limit." };
  for (let k = 0; k < 5; k++) {
    const ok = await api("POST", "/api/contact", { headers: sameIp, body });
    assert.equal(ok.status, 202);
  }
  const blocked = await api("POST", "/api/contact", { headers: sameIp, body });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.message, "Too many messages. Please try again later.");
});

test("admin a) auth gates for GET /", { concurrency: false }, async () => {
  const { token: adminToken } = await seedUser({ admin: true });
  const { token: userToken } = await seedUser();

  const r1 = await api("GET", "/api/contact");
  assert.equal(r1.status, 401);

  const r2 = await api("GET", "/api/contact", { token: userToken });
  assert.equal(r2.status, 403);

  const r3 = await api("GET", "/api/contact", { token: adminToken });
  assert.equal(r3.status, 200);
  assert.ok(r3.body.summary.all >= (await ContactMessage.countDocuments()));
  assert.ok(Array.isArray(r3.body.data));
  for (const d of r3.body.data) {
    assert.equal(Object.prototype.hasOwnProperty.call(d, "ip"), false);
  }
});

test("admin b) filters/pagination", { concurrency: false }, async () => {
  const { token: adminToken } = await seedUser({ admin: true });

  const rNew = await api("GET", "/api/contact?status=new", { token: adminToken });
  assert.equal(rNew.status, 200);
  assert.ok(rNew.body.data.every((d: any) => d.status === "new"));

  const rBogus = await api("GET", "/api/contact?status=bogus", { token: adminToken });
  assert.equal(rBogus.status, 400);

  const ip = nextIp();
  await api("POST", "/api/contact", {
    headers: ip,
    body: { name: "Find Me", email: "findme@example.com", topic: "Gifting", message: "Hello there, I have a question." },
  });

  const rQ = await api("GET", "/api/contact?q=findme", { token: adminToken });
  assert.equal(rQ.status, 200);
  assert.ok(rQ.body.data.some((d: any) => d.email === "findme@example.com"));

  const longQ = "a".repeat(101);
  const rLong = await api("GET", `/api/contact?q=${longQ}`, { token: adminToken });
  assert.equal(rLong.status, 400);

  const rLimit = await api("GET", "/api/contact?limit=2", { token: adminToken });
  assert.equal(rLimit.status, 200);
  assert.ok(rLimit.body.data.length <= 2);
  assert.equal(rLimit.body.limit, 2);

  const rPage = await api("GET", "/api/contact?page=0", { token: adminToken });
  assert.equal(rPage.status, 400);
});

test("admin c) GET /:id", { concurrency: false }, async () => {
  const { token: adminToken } = await seedUser({ admin: true });

  const list = await api("GET", "/api/contact?limit=1", { token: adminToken });
  assert.equal(list.status, 200);
  const id = list.body.data[0]._id;

  const r = await api("GET", `/api/contact/${id}`, { token: adminToken });
  assert.equal(r.status, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(r.body.data, "ip"), true);

  const bad = await api("GET", "/api/contact/not-an-id", { token: adminToken });
  assert.equal(bad.status, 400);

  const unk = await api("GET", "/api/contact/507f1f77bcf86cd799439011", { token: adminToken });
  assert.equal(unk.status, 404);
});

test("admin d) PATCH", { concurrency: false }, async () => {
  const { token: adminToken } = await seedUser({ admin: true });
  const { token: userToken } = await seedUser();

  const ip = nextIp();
  const post = await api("POST", "/api/contact", {
    headers: ip,
    body: { name: "Patch Me", email: "patchme@example.com", topic: "Gifting", message: "Hello there, I have a question." },
  });
  assert.equal(post.status, 202);

  const doc = await ContactMessage.findOne({ email: "patchme@example.com" });
  const id = String(doc!._id);

  const empty = await api("PATCH", `/api/contact/${id}`, { token: adminToken, body: {} });
  assert.equal(empty.status, 400);

  const bogus = await api("PATCH", `/api/contact/${id}`, { token: adminToken, body: { status: "bogus" } });
  assert.equal(bogus.status, 400);

  const asUser = await api("PATCH", `/api/contact/${id}`, { token: userToken, body: { status: "replied" } });
  assert.equal(asUser.status, 403);

  const r1 = await api("PATCH", `/api/contact/${id}`, { token: adminToken, body: { status: "replied" } });
  assert.equal(r1.status, 200);
  assert.ok(r1.body.data.repliedAt);

  const r2 = await api("PATCH", `/api/contact/${id}`, { token: adminToken, body: { status: "closed" } });
  assert.equal(r2.status, 200);
  assert.ok(r2.body.data.closedAt);

  const r3 = await api("PATCH", `/api/contact/${id}`, { token: adminToken, body: { status: "new" } });
  assert.equal(r3.status, 200);
  assert.equal(r3.body.data.closedAt, null);

  const r4 = await api("PATCH", `/api/contact/${id}`, { token: adminToken, body: { adminNote: "  hello  " } });
  assert.equal(r4.status, 200);
  assert.equal(r4.body.data.adminNote, "hello");
});

test("teardown: disconnect", { concurrency: false }, async () => {
  await disconnect();
});
