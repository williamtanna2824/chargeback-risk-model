const crypto = require("crypto");

const PAN_PATTERN = /\b(?:\d[ -]*?){13,19}\b/;

const rateBuckets = new Map();

function getAllowedOrigins() {
  const raw = process.env.ALLOWED_ORIGINS || "http://localhost:3000";
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

function resolveCorsOrigin(req) {
  const origins = getAllowedOrigins();
  const origin = req.headers.origin;
  if (!origin) return origins[0] || "*";
  if (origins.includes("*") || origins.includes(origin)) return origin;
  return null;
}

function corsHeaders(req) {
  const origin = resolveCorsOrigin(req);
  return {
    "Access-Control-Allow-Origin": origin || "null",
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Webhook-Signature",
    "Vary": "Origin"
  };
}

function checkRateLimit(ip, routeKey, limit = 60, windowMs = 60000) {
  const key = `${ip}:${routeKey}`;
  const now = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.start > windowMs) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > limit) {
    return false;
  }
  return true;
}

function containsPanLikeData(text) {
  if (!text || typeof text !== "string") return false;
  const digits = text.replace(/\D/g, "");
  if (digits.length >= 13 && digits.length <= 19) {
    return PAN_PATTERN.test(text);
  }
  return false;
}

function scanForPan(body) {
  const str = typeof body === "string" ? body : JSON.stringify(body);
  return containsPanLikeData(str);
}

function verifyWebhookHmac(rawBody, signatureHeader, secret) {
  if (!secret) return true;
  if (!signatureHeader) return false;

  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const provided = signatureHeader.replace(/^sha256=/i, "").trim();

  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
  } catch {
    return false;
  }
}

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) return String(forwarded).split(",")[0].trim();
  return req.socket.remoteAddress || "unknown";
}

module.exports = {
  corsHeaders,
  checkRateLimit,
  scanForPan,
  verifyWebhookHmac,
  getClientIp,
  getAllowedOrigins
};
