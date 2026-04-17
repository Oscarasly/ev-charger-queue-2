const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const url = require("url");

// ─── Config ──────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const MAX_CHARGE_MS = 4 * 60 * 60 * 1000;
const CLAIM_WINDOW_MS = 15 * 60 * 1000;
const MAX_BOOKING_HOURS = 4;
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
  return { users: {}, chargers: {}, queue: [], notifications: {}, claimWindow: null, sessions: [], bookings: [] };
}

function saveData() {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2)); } catch (e) { console.error("Error saving:", e); }
}

let data = loadData();

// Initialize / migrate
if (!data.chargers || Object.keys(data.chargers).length === 0) {
  data.chargers = {};
  CHARGERS.forEach(c => { data.chargers[c.id] = { status: "available", userId: null, startTime: null }; });
}
if (!data.queue) data.queue = [];
if (!data.notifications) data.notifications = {};
if (!data.sessions) data.sessions = [];
if (!data.bookings) data.bookings = [];
saveData();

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

// ─── Booking Helpers ─────────────────────────────────────────────────────
function cleanExpiredBookings() {
  const now = Date.now();
  const before = data.bookings.length;
  data.bookings = data.bookings.filter(b => b.endTime > now || b.status === "completed");
  // Also mark past non-completed bookings
  data.bookings.forEach(b => {
    if (b.endTime <= now && b.status === "confirmed") b.status = "expired";
  });
  if (data.bookings.length !== before) saveData();
}

function hasOverlap(chargerId, startTime, endTime, excludeBookingId) {
  return data.bookings.some(b =>
    b.chargerId === chargerId &&
    b.id !== excludeBookingId &&
    b.status === "confirmed" &&
    b.startTime < endTime &&
    b.endTime > startTime
  );
}

function getActiveBooking(chargerId) {
  const now = Date.now();
  return data.bookings.find(b =>
    b.chargerId === chargerId &&
    b.status === "confirmed" &&
    b.startTime <= now &&
    b.endTime > now
  );
}

function getUpcomingBookings(chargerId) {
  const now = Date.now();
  return data.bookings
    .filter(b => b.chargerId === chargerId && b.status === "confirmed" && b.endTime > now)
    .sort((a, b) => a.startTime - b.startTime);
}

function getUserBookings(userId) {
  const now = Date.now();
  return data.bookings
    .filter(b => b.userId === userId && b.endTime > now && b.status === "confirmed")
    .sort((a, b) => a.startTime - b.startTime);
}

// ─── State Builder ───────────────────────────────────────────────────────
function getFullState(userId) {
  cleanExpiredBookings();
  return {
    chargers: data.chargers,
    chargerList: CHARGERS,
    queue: data.queue.map((q, idx) => {
      const u = data.users[q.userId];
      return { userId: q.userId, name: u?.name || "Unknown", plate: u?.plate || "?", car: u?.car || "", joinedAt: q.joinedAt, position: idx + 1 };
    }),
    claimWindow: data.claimWindow,
    notifications: userId && data.notifications[userId] ? data.notifications[userId].slice(0, 10) : [],
    config: { maxChargeMs: MAX_CHARGE_MS, claimWindowMs: CLAIM_WINDOW_MS, maxBookingHours: MAX_BOOKING_HOURS },
    bookings: data.bookings
      .filter(b => b.status === "confirmed" && b.endTime > Date.now())
      .map(b => {
        const u = data.users[b.userId];
        return { id: b.id, chargerId: b.chargerId, userId: b.userId, plate: u?.plate || "?", name: u?.name || "?", startTime: b.startTime, endTime: b.endTime, status: b.status };
      })
      .sort((a, b) => a.startTime - b.startTime),
    myBookings: userId ? getUserBookings(userId) : [],
  };
}

// ─── SSE ─────────────────────────────────────────────────────────────────
const sseClients = new Map();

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
  // Don't assign queue if there's an active or imminent booking
  const now = Date.now();
  const imminent = data.bookings.find(b =>
    b.chargerId === chargerId && b.status === "confirmed" && b.startTime <= now + 5 * 60 * 1000 && b.endTime > now
  );
  if (imminent) { data.claimWindow = null; saveData(); return; }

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

// ─── Background Timer ────────────────────────────────────────────────────
setInterval(() => {
  let changed = false;

  // Claim window expiry
  if (data.claimWindow && Date.now() > data.claimWindow.expiresAt) {
    const expiredUserId = data.claimWindow.userId;
    const chargerId = data.claimWindow.chargerId;
    data.claimWindow = null;
    addNotification(expiredUserId, "Your claim window expired. You've been removed from the queue.", "warning");
    processNextInQueue(chargerId);
    changed = true;
  }

  // Max charging time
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

  // Booking start reminders (5 min before)
  const now = Date.now();
  data.bookings.forEach(b => {
    if (b.status === "confirmed" && !b.reminded && b.startTime - now <= 5 * 60 * 1000 && b.startTime > now) {
      b.reminded = true;
      const chargerName = CHARGERS.find(c => c.id === b.chargerId)?.name;
      addNotification(b.userId, `Your booking on ${chargerName} starts in 5 minutes!`, "success");
      changed = true;
    }
  });

  // Auto-end charging if a booking is about to start on that charger
  data.bookings.forEach(b => {
    if (b.status === "confirmed" && b.startTime <= now + 2 * 60 * 1000 && b.startTime > now) {
      const charger = data.chargers[b.chargerId];
      if (charger?.status === "in_use" && charger.userId !== b.userId) {
        addNotification(charger.userId, `A booking is about to start on this charger. Your session has ended.`, "warning");
        data.chargers[b.chargerId] = { status: "available", userId: null, startTime: null };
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

  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" });
    return res.end();
  }

  // ── Admin API ──
  const ADMIN_KEY = process.env.ADMIN_KEY || "evqueue2024";

  if (pathname === "/api/admin/users" && req.method === "GET") {
    if (parsed.query.key !== ADMIN_KEY) return sendJson(res, 401, { error: "Invalid admin key" });
    const users = Object.values(data.users).map(u => ({
      name: u.name, plate: u.plate, car: u.car, phone: u.phone,
      registeredAt: new Date(u.createdAt).toISOString(),
    }));
    return sendJson(res, 200, { total: users.length, users });
  }

  if (pathname === "/api/admin/status" && req.method === "GET") {
    if (parsed.query.key !== ADMIN_KEY) return sendJson(res, 401, { error: "Invalid admin key" });
    cleanExpiredBookings();
    return sendJson(res, 200, {
      totalUsers: Object.keys(data.users).length,
      chargers: data.chargers,
      queueLength: data.queue.length,
      queue: data.queue.map(q => {
        const u = data.users[q.userId];
        return { plate: u?.plate, name: u?.name, joinedAt: new Date(q.joinedAt).toISOString() };
      }),
      activeBookings: data.bookings.filter(b => b.status === "confirmed" && b.endTime > Date.now()).map(b => {
        const u = data.users[b.userId];
        return { plate: u?.plate, name: u?.name, charger: b.chargerId, start: new Date(b.startTime).toISOString(), end: new Date(b.endTime).toISOString() };
      }),
      claimWindow: data.claimWindow,
      connectedClients: sseClients.size,
    });
  }

  if (pathname === "/api/admin/remove-user" && req.method === "POST") {
    if (parsed.query.key !== ADMIN_KEY) return sendJson(res, 401, { error: "Invalid admin key" });
    try {
      const { plate } = await parseBody(req);
      const user = Object.values(data.users).find(u => u.plate === plate?.toUpperCase().trim());
      if (!user) return sendJson(res, 404, { error: "User not found" });
      data.queue = data.queue.filter(q => q.userId !== user.id);
      Object.entries(data.chargers).forEach(([id, c]) => {
        if (c.userId === user.id) { data.chargers[id] = { status: "available", userId: null, startTime: null }; processNextInQueue(id); }
      });
      if (data.claimWindow?.userId === user.id) { const cId = data.claimWindow.chargerId; data.claimWindow = null; processNextInQueue(cId); }
      data.bookings = data.bookings.filter(b => b.userId !== user.id);
      delete data.users[user.id];
      delete data.notifications[user.id];
      saveData(); broadcastState();
      return sendJson(res, 200, { message: `User ${plate} removed` });
    } catch (e) { return sendJson(res, 500, { error: "Failed" }); }
  }

  // ── Auth ──
  if (pathname === "/api/register" && req.method === "POST") {
    try {
      const { name, plate, car, phone, pin } = await parseBody(req);
      if (!name || !plate || !car || !pin) return sendJson(res, 400, { error: "Name, plate number, car, and PIN are required" });
      if (pin.length < 4) return sendJson(res, 400, { error: "PIN must be at least 4 digits" });
      const plateUpper = plate.toUpperCase().trim().replace(/\s+/g, " ");
      const existing = Object.values(data.users).find(u => u.plate === plateUpper);
      if (existing) return sendJson(res, 409, { error: "This plate number is already registered" });
      const id = uuid();
      data.users[id] = { id, name: name.trim(), plate: plateUpper, car: car.trim(), phone: (phone || "").trim(), pinHash: hashPin(pin), createdAt: Date.now() };
      saveData();
      return sendJson(res, 200, { user: { id, name: name.trim(), plate: plateUpper, car: car.trim(), phone: (phone || "").trim() } });
    } catch (e) { return sendJson(res, 500, { error: "Registration failed" }); }
  }

  if (pathname === "/api/login" && req.method === "POST") {
    try {
      const { plate, pin } = await parseBody(req);
      if (!plate || !pin) return sendJson(res, 400, { error: "Plate number and PIN are required" });
      const user = Object.values(data.users).find(u => u.plate === plate.toUpperCase().trim().replace(/\s+/g, " "));
      if (!user) return sendJson(res, 404, { error: "Plate not found. Please register first." });
      if (user.pinHash !== hashPin(pin)) return sendJson(res, 401, { error: "Incorrect PIN" });
      return sendJson(res, 200, { user: { id: user.id, name: user.name, plate: user.plate, car: user.car, phone: user.phone } });
    } catch (e) { return sendJson(res, 500, { error: "Login failed" }); }
  }

  // ── SSE ──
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
    const keepAlive = setInterval(() => {
      try { res.write(": keepalive\n\n"); } catch (e) { clearInterval(keepAlive); sseClients.delete(clientId); }
    }, 30000);
    req.on("close", () => clearInterval(keepAlive));
    return;
  }

  // ── Queue Actions ──
  if (pathname === "/api/join-queue" && req.method === "POST") {
    try {
      const { userId } = await parseBody(req);
      if (!userId) return sendJson(res, 400, { error: "userId required" });
      const inQueue = data.queue.some(q => q.userId === userId);
      const isCharging = Object.values(data.chargers).some(c => c.userId === userId);
      const hasClaim = data.claimWindow?.userId === userId;
      if (inQueue || isCharging || hasClaim) return sendJson(res, 409, { error: "You're already in the queue or charging." });

      const freeCharger = Object.entries(data.chargers).find(([id, c]) => {
        if (c.status !== "available") return false;
        // Don't assign if there's a booking starting soon
        const upcoming = getActiveBooking(id);
        return !upcoming;
      });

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
      const validClaim = data.claimWindow?.userId === userId && data.claimWindow?.chargerId === chargerId;
      const chargerFree = data.chargers[chargerId]?.status === "available";
      // Also allow if user has an active booking on this charger
      const activeBooking = data.bookings.find(b => b.userId === userId && b.chargerId === chargerId && b.status === "confirmed" && b.startTime <= Date.now() && b.endTime > Date.now());
      if (!validClaim && !chargerFree && !activeBooking) return sendJson(res, 403, { error: "Charger not available for you" });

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
      const session = data.sessions.find(s => s.chargerId === chargerId && s.userId === userId && !s.endedAt);
      if (session) session.endedAt = Date.now();
      addNotification(userId, "Charging stopped. Thank you!", "info");
      processNextInQueue(chargerId);
      saveData(); broadcastState();
      return sendJson(res, 200, { message: "Charging stopped" });
    } catch (e) { return sendJson(res, 500, { error: "Failed" }); }
  }

  // ── Booking Actions ──
  if (pathname === "/api/book" && req.method === "POST") {
    try {
      const { userId, chargerId, startTime, endTime } = await parseBody(req);
      if (!userId || !chargerId || !startTime || !endTime) return sendJson(res, 400, { error: "All fields required" });

      const start = Number(startTime);
      const end = Number(endTime);
      const now = Date.now();
      const durationHrs = (end - start) / (60 * 60 * 1000);

      if (start < now - 60000) return sendJson(res, 400, { error: "Cannot book in the past" });
      if (end <= start) return sendJson(res, 400, { error: "End time must be after start time" });
      if (durationHrs > MAX_BOOKING_HOURS) return sendJson(res, 400, { error: `Maximum booking duration is ${MAX_BOOKING_HOURS} hours` });
      if (durationHrs < 0.5) return sendJson(res, 400, { error: "Minimum booking duration is 30 minutes" });

      // Check max 7 days ahead
      if (start > now + 7 * 24 * 60 * 60 * 1000) return sendJson(res, 400, { error: "Cannot book more than 7 days in advance" });

      // Check overlap
      if (hasOverlap(chargerId, start, end, null)) return sendJson(res, 409, { error: "This time slot overlaps with an existing booking" });

      // Check user doesn't have too many active bookings
      const userBookings = getUserBookings(userId);
      if (userBookings.length >= 2) return sendJson(res, 409, { error: "You can have a maximum of 2 active bookings" });

      const booking = { id: uuid(), userId, chargerId, startTime: start, endTime: end, status: "confirmed", createdAt: now };
      data.bookings.push(booking);

      const chargerName = CHARGERS.find(c => c.id === chargerId)?.name;
      const startStr = new Date(start).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      addNotification(userId, `Booking confirmed: ${chargerName} on ${startStr}`, "success");

      saveData(); broadcastState();
      return sendJson(res, 200, { message: "Booking confirmed", booking });
    } catch (e) { return sendJson(res, 500, { error: "Booking failed" }); }
  }

  if (pathname === "/api/cancel-booking" && req.method === "POST") {
    try {
      const { userId, bookingId } = await parseBody(req);
      const booking = data.bookings.find(b => b.id === bookingId && b.userId === userId);
      if (!booking) return sendJson(res, 404, { error: "Booking not found" });
      booking.status = "cancelled";
      addNotification(userId, "Booking cancelled.", "info");
      saveData(); broadcastState();
      return sendJson(res, 200, { message: "Booking cancelled" });
    } catch (e) { return sendJson(res, 500, { error: "Failed" }); }
  }

  // ── Static Files ──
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
