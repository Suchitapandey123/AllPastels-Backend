import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { renderEmail, renderText } from "../services/email/layout";
import { buildOrderConfirmationEmail, buildOrderStatusEmail } from "../utils/mailer";

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = { ...process.env };
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

test("a) renderEmail contains tagline, title, bg and copyright; no .svg", () => {
  delete process.env.EMAIL_LOGO_URL;
  delete process.env.SOCIAL_INSTAGRAM_URL;
  delete process.env.SOCIAL_FACEBOOK_URL;
  delete process.env.SOCIAL_PINTEREST_URL;
  const html = renderEmail({ title: "Hello", bodyHtml: "<p>body</p>" });
  assert.match(html, /Everyday, elevated\./);
  assert.match(html, /Hello/);
  assert.match(html, /#29301d/);
  assert.match(html, /&copy;/);
  assert.doesNotMatch(html, /\.svg/i);
});

test("b) logo image vs wordmark", () => {
  process.env.EMAIL_LOGO_URL = "https://x/logo.png";
  let html = renderEmail({ title: "T", bodyHtml: "" });
  assert.match(html, /<img src="https:\/\/x\/logo\.png"/);
  process.env.EMAIL_LOGO_URL = "https://x/logo.svg";
  html = renderEmail({ title: "T", bodyHtml: "" });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /AllPastels/);
});

test("c) social rows", () => {
  delete process.env.SOCIAL_INSTAGRAM_URL;
  delete process.env.SOCIAL_FACEBOOK_URL;
  delete process.env.SOCIAL_PINTEREST_URL;
  delete process.env.EMAIL_ICON_BASE_URL;
  let html = renderEmail({ title: "T", bodyHtml: "" });
  assert.doesNotMatch(html, /instagram/i);

  process.env.SOCIAL_INSTAGRAM_URL = "https://insta.example";
  html = renderEmail({ title: "T", bodyHtml: "" });
  assert.match(html, /Instagram/);
  assert.doesNotMatch(html, /instagram\.png/i);

  process.env.EMAIL_ICON_BASE_URL = "https://cdn/x/";
  html = renderEmail({ title: "T", bodyHtml: "" });
  assert.match(html, /https:\/\/cdn\/x\/instagram\.png/);
});

test("d) support phone", () => {
  process.env.SUPPORT_PHONE = "12345";
  let html = renderEmail({ title: "T", bodyHtml: "" });
  assert.match(html, /or call/);
  delete process.env.SUPPORT_PHONE;
  html = renderEmail({ title: "T", bodyHtml: "" });
  assert.doesNotMatch(html, /or call/);
});

test("e) title escaped", () => {
  const html = renderEmail({ title: "<script>", bodyHtml: "" });
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test("f) preheader hidden and cta href escaped", () => {
  const html = renderEmail({
    preheader: "secret <x>",
    title: "T",
    bodyHtml: "",
    cta: { label: "Click", url: 'https://example.com/a"b' },
  });
  assert.match(html, /display:none;max-height:0;overflow:hidden;opacity:0;/);
  assert.match(html, /secret &lt;x&gt;/);
  assert.match(html, /href="https:\/\/example\.com\/a&quot;b"/);
});

test("g) order emails contain tagline, footer, buttons", () => {
  process.env.FRONTEND_URL = "http://localhost:3000";
  const order = { orderNumber: "ORD-1", customerEmail: "a@b.com", total: 100 };
  const items = [{ name: "Linen Shirt", quantity: 1, lineTotal: 100 }];
  const c = buildOrderConfirmationEmail({ order, items, customerName: "Test" });
  assert.match(c.html, /Everyday, elevated\./);
  assert.match(c.html, /Need help\? Email/);
  assert.match(c.html, /View your order/);
  const s = buildOrderStatusEmail({ order, items, status: "shipped", previousStatus: "processing" });
  assert.match(s.html, /Everyday, elevated\./);
  assert.match(s.html, /Need help\? Email/);
  assert.match(s.html, /Track your order/);
});

test("h) renderText includes support line and cta url", () => {
  const text = renderText({ greeting: "Hi", lines: ["line1"], cta: { label: "Go", url: "https://example.com/x" } });
  assert.match(text, /Need help\? Email/);
  assert.match(text, /https:\/\/example\.com\/x/);
});