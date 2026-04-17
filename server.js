const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const url = require("url");

// ─── Config ──────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const MAX_CHARGE_MS = 4 * 60 * 60 * 1000;
const CLAIM_WINDOW_MS = 15 * 60 * 1000;
const DATA_FILE = path.join(__dirname, "data.json");
const CHARGERS = [
  { id: "charger-1", name: "Charger 1", location: "P1 — Spot A3" },
  { id: "charger-2", name: "Charger 2", location: "P1 — Spot A4" },
];

// ─── Data Persistence ────────────────────────────────────────────────────
function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch (e) { console.error("Error loading data:", e); }
  return { users: {}, chargers: {}, queue: [], notifications: {}, claimWindow: null, sessions: [] };
}

function saveData() {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2)); } catch (e) { console.error("Error saving:", e); }
}

let data = loadData();

// Initialize charger state if empty
if (!data.chargers || Object.keys(data.chargers).length === 0) {
  data.chargers = {};
  CHARGERS.forEach(c => { data.chargers[c.id] = { status: "available", userId: null, startTime: null }; });
  saveData();
}
if (!data.queue) data.queue = [];
if (!data.notifications) data.notifications = {};
if (!data.sessions) data.sessions = [];

// ─── Helpers ─────────────────────────────────────────────────────────────
const uuid = () => crypto.randomUUID();
const hashPin = (pin) => crypto.createHash("sha256").update(pin + "evqueue_salt_2024").digest("hex");

function addNotification(userId, message, type = "info") {
  if (!data.notifications[userId]) data.notifications[userId] = [];
  const notif = { id: uuid(), message, type, created_at: Date.now(), read: false };
  data.notifications[userId].unshift(notif);
  if (data.notifications[userId].length > 20) data.notifications[userId] = data.notifications[userId].slice(0, 20);
  saveData();
  return notif;
}

function getFullState(userId) {
  return {
    chargers: data.chargers,
    chargerList: CHARGERS,
    queue: data.queue.map((q, idx) => {
      const u = data.users[q.userId];
      return { userId: q.userId, name: u?.name || "Unknown", unit: u?.unit || "?", car: u?.car || "", joinedAt: q.joinedAt, position: idx + 1 };
    }),
    claimWindow: data.claimWindow,
    notifications: userId && data.notifications[userId] ? data.notifications[userId].slice(0, 10) : [],
    config: { maxChargeMs: MAX_CHARGE_MS, claimWindowMs: CLAIM_WINDOW_MS },
  };
}

// ─── SSE (Server-Sent Events) for Real-Time ──────────────────────────────
const sseClients = new Map(); // Map<clientId, { res, userId }>

function broadcastState() {
  for (const [clientId, client] of sseClients) {
    try {
      const state = getFullState(client.userId);
      client.res.write(`data: ${JSON.stringify({ type: "state_update", payload: state })}\n\n`);
    } catch (e) { sseClients.delete(clientId); }
  }
}

function sendToUser(userId, event) {
  for (const [clientId, client] of sseClients) {
    if (client.userId === userId) {
      try { client.res.write(`data: ${JSON.stringify(event)}\n\n`); } catch (e) { sseClients.delete(clientId); }
    }
  }
}

function processNextInQueue(chargerId) {
  if (data.queue.length > 0) {
    const next = data.queue.shift();
    data.claimWindow = { userId: next.userId, chargerId, expiresAt: Date.now() + CLAIM_WINDOW_MS };
    const chargerName = CHARGERS.find(c => c.id === chargerId)?.name;
    const notif = addNotification(next.userId, `It's your turn! ${chargerName} is available. You have 15 minutes to start charging.`, "success");
    sendToUser(next.userId, { type: "notification", payload: notif });
    saveData();
  } else {
    data.claimWindow = null;
    saveData();
  }
}

// ─── Background Timer (claim expiry + max charge) ────────────────────────
setInterval(() => {
  let changed = false;

  // Check claim window expiry
  if (data.claimWindow && Date.now() > data.claimWindow.expiresAt) {
    const expiredUserId = data.claimWindow.userId;
    const chargerId = data.claimWindow.chargerId;
    data.claimWindow = null;
    addNotification(expiredUserId, "Your claim window expired. You've been removed from the queue.", "warning");
    processNextInQueue(chargerId);
    changed = true;
  }

  // Check max charging time
  Object.entries(data.chargers).forEach(([id, c]) => {
    if (c.status === "in_use" && c.startTime) {
      const elapsed = Date.now() - c.startTime;
      if (elapsed >= MAX_CHARGE_MS) {
        addNotification(c.userId, "Maximum charging time reached. Your session has ended automatically.", "warning");
        data.chargers[id] = { status: "available", userId: null, startTime: null };
        processNextInQueue(id);
        changed = true;
      }
    }
  });

  if (changed) { saveData(); broadcastState(); }
}, 5000);

// ─── HTTP Server ─────────────────────────────────────────────────────────
const MIME = { ".html": "text/html", ".css": "text/css", ".js": "application/javascript", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => { body += chunk; if (body.length > 1e6) { req.destroy(); reject(new Error("Too large")); } });
    req.on("end", () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;

  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" });
    return res.end();
  }

  // ── API Routes ──
  if (pathname === "/api/register" && req.method === "POST") {
    try {
      const { name, unit, car, phone, pin } = await parseBody(req);
      if (!name || !unit || !car || !pin) return sendJson(res, 400, { error: "Name, unit, car, and PIN are required" });
      if (pin.length < 4) return sendJson(res, 400, { error: "PIN must be at least 4 digits" });
      const unitUpper = unit.toUpperCase().trim();
      const existing = Object.values(data.users).find(u => u.unit === unitUpper);
      if (existing) return sendJson(res, 409, { error: "This unit is already registered" });
      const id = uuid();
      data.users[id] = { id, name: name.trim(), unit: unitUpper, car: car.trim(), phone: (phone || "").trim(), pinHash: hashPin(pin), createdAt: Date.now() };
      saveData();
      return sendJson(res, 200, { user: { id, name: name.trim(), unit: unitUpper, car: car.trim(), phone: (phone || "").trim() } });
    } catch (e) { return sendJson(res, 500, { error: "Registration failed" }); }
  }

  if (pathname === "/api/login" && req.method === "POST") {
    try {
      const { unit, pin } = await parseBody(req);
      if (!unit || !pin) return sendJson(res, 400, { error: "Unit and PIN are required" });
      const user = Object.values(data.users).find(u => u.unit === unit.toUpperCase().trim());
      if (!user) return sendJson(res, 404, { error: "Unit not found. Please register first." });
      if (user.pinHash !== hashPin(pin)) return sendJson(res, 401, { error: "Incorrect PIN" });
      return sendJson(res, 200, { user: { id: user.id, name: user.name, unit: user.unit, car: user.car, phone: user.phone } });
    } catch (e) { return sendJson(res, 500, { error: "Login failed" }); }
  }

  // ── SSE Endpoint ──
  if (pathname === "/api/events") {
    const userId = parsed.query.userId;
    const clientId = uuid();
    res.writeHead(200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "*", "X-Accel-Buffering": "no",
    });
    res.write(`data: ${JSON.stringify({ type: "connected", payload: { clientId } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "state_update", payload: getFullState(userId) })}\n\n`);
    sseClients.set(clientId, { res, userId });
    req.on("close", () => sseClients.delete(clientId));
    // Keep alive
    const keepAlive = setInterval(() => {
      try { res.write(": keepalive\n\n"); } catch (e) { clearInterval(keepAlive); sseClients.delete(clientId); }
    }, 30000);
    req.on("close", () => clearInterval(keepAlive));
    return;
  }

  // ── Action Endpoints ──
  if (pathname === "/api/join-queue" && req.method === "POST") {
    try {
      const { userId } = await parseBody(req);
      if (!userId) return sendJson(res, 400, { error: "userId required" });
      const inQueue = data.queue.some(q => q.userId === userId);
      const isCharging = Object.values(data.chargers).some(c => c.userId === userId);
      const hasClaim = data.claimWindow?.userId === userId;
      if (inQueue || isCharging || hasClaim) return sendJson(res, 409, { error: "You're already in the queue or charging." });

      // Check if a charger is free
      const freeCharger = Object.entries(data.chargers).find(([_, c]) => c.status === "available");
      if (freeCharger && !data.claimWindow) {
        data.claimWindow = { userId, chargerId: freeCharger[0], expiresAt: Date.now() + CLAIM_WINDOW_MS };
        const chargerName = CHARGERS.find(c => c.id === freeCharger[0])?.name;
        addNotification(userId, `${chargerName} is available now! You have 15 minutes to start charging.`, "success");
        saveData(); broadcastState();
        return sendJson(res, 200, { message: "A charger is free! You have 15 minutes to start." });
      }

      data.queue.push({ userId, joinedAt: Date.now() });
      const pos = data.queue.length;
      addNotification(userId, `You joined the queue. Position: #${pos}`, "info");
      saveData(); broadcastState();
      return sendJson(res, 200, { message: `You're #${pos} in the queue`, position: pos });
    } catch (e) { return sendJson(res, 500, { error: "Failed to join queue" }); }
  }

  if (pathname === "/api/leave-queue" && req.method === "POST") {
    try {
      const { userId } = await parseBody(req);
      data.queue = data.queue.filter(q => q.userId !== userId);
      if (data.claimWindow?.userId === userId) {
        const chargerId = data.claimWindow.chargerId;
        data.claimWindow = null;
        processNextInQueue(chargerId);
      }
      addNotification(userId, "You left the queue.", "info");
      saveData(); broadcastState();
      return sendJson(res, 200, { message: "Left the queue" });
    } catch (e) { return sendJson(res, 500, { error: "Failed" }); }
  }

  if (pathname === "/api/start-charging" && req.method === "POST") {
    try {
      const { userId, chargerId } = await parseBody(req);
      if (!userId || !chargerId) return sendJson(res, 400, { error: "userId and chargerId required" });
      // Verify claim or charger is available
      const validClaim = data.claimWindow?.userId === userId && data.claimWindow?.chargerId === chargerId;
      const chargerFree = data.chargers[chargerId]?.status === "available";
      if (!validClaim && !chargerFree) return sendJson(res, 403, { error: "Charger not available for you" });

      data.chargers[chargerId] = { status: "in_use", userId, startTime: Date.now() };
      if (data.claimWindow?.userId === userId) data.claimWindow = null;
      data.queue = data.queue.filter(q => q.userId !== userId);
      data.sessions.push({ id: uuid(), chargerId, userId, startedAt: Date.now(), endedAt: null });
      addNotification(userId, "Charging started!", "success");
      saveData(); broadcastState();
      return sendJson(res, 200, { message: "Charging started" });
    } catch (e) { return sendJson(res, 500, { error: "Failed" }); }
  }

  if (pathname === "/api/stop-charging" && req.method === "POST") {
    try {
      const { userId, chargerId } = await parseBody(req);
      if (!userId || !chargerId) return sendJson(res, 400, { error: "userId and chargerId required" });
      const charger = data.chargers[chargerId];
      if (!charger || charger.userId !== userId) return sendJson(res, 403, { error: "You're not charging here" });

      data.chargers[chargerId] = { status: "available", userId: null, startTime: null };
      // End the session record
      const session = data.sessions.find(s => s.chargerId === chargerId && s.userId === userId && !s.endedAt);
      if (session) session.endedAt = Date.now();
      addNotification(userId, "Charging stopped. Thank you!", "info");
      processNextInQueue(chargerId);
      saveData(); broadcastState();
      return sendJson(res, 200, { message: "Charging stopped" });
    } catch (e) { return sendJson(res, 500, { error: "Failed" }); }
  }

  // ── Serve Static Files ──
  let filePath = pathname === "/" ? "/index.html" : pathname;
  filePath = path.join(__dirname, "public", filePath);
  const ext = path.extname(filePath);
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const content = fs.readFileSync(filePath);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      return res.end(content);
    }
  } catch (e) {}
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not Found");
});

server.listen(PORT, () => {
  console.log(`\n⚡ EV Charger Queue running at http://localhost:${PORT}\n`);
});
