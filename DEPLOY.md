 # EV Charger Queue — Deployment Guide

## What You Have

A complete web app with:
- **server.js** — the backend (Node.js, zero external dependencies)
- **public/index.html** — the mobile-first frontend
- **package.json** — project config

## Option 1: Deploy on Railway (Recommended — Easiest)

Railway gives you a live URL in minutes, free tier available.

### Steps:

1. **Create a GitHub account** (if you don't have one): https://github.com/signup
2. **Create a new repository:**
   - Go to https://github.com/new
   - Name it `ev-charger-queue`
   - Set it to **Private**
   - Click "Create repository"
3. **Upload the files:**
   - On the repo page, click "uploading an existing file"
   - Drag and drop ALL files from the `ev-charger-queue` folder
   - Make sure to include: `server.js`, `package.json`, and the `public/` folder with `index.html` and `manifest.json`
   - Click "Commit changes"
4. **Deploy on Railway:**
   - Go to https://railway.app and sign in with GitHub
   - Click "New Project" → "Deploy from GitHub Repo"
   - Select your `ev-charger-queue` repo
   - Railway auto-detects Node.js and deploys
   - Click "Settings" → "Networking" → "Generate Domain" to get your public URL
5. **Share the URL** with building residents!

### Cost:
Railway's free trial gives you $5 credit (enough for months of this lightweight app). After that, ~$5/month.

---

## Option 2: Deploy on Render

1. Go to https://render.com and sign in with GitHub
2. Click "New" → "Web Service"
3. Connect your GitHub repo
4. Settings:
   - **Build Command:** (leave empty)
   - **Start Command:** `node server.js`
5. Click "Create Web Service"
6. Your app will be live at `https://your-app.onrender.com`

### Cost:
Free tier available (app sleeps after 15 min of inactivity, wakes on next visit).

---

## Option 3: Run Locally (For Testing)

If you just want to try it on your computer:

1. Install Node.js from https://nodejs.org (download the LTS version)
2. Open Terminal (Mac) or Command Prompt (Windows)
3. Navigate to the folder: `cd path/to/ev-charger-queue`
4. Run: `node server.js`
5. Open http://localhost:3000 in your browser

---

## Configuration

To change settings, edit these values at the top of `server.js`:

| Setting | Default | What it does |
|---------|---------|-------------|
| `PORT` | 3000 | Server port |
| `MAX_CHARGE_MS` | 4 hours | Maximum charging session |
| `CLAIM_WINDOW_MS` | 15 minutes | Time to claim your turn |
| Charger names/locations | See `CHARGERS` array | Edit to match your building |

## How Residents Use It

1. Open the URL on their phone
2. Register with unit number, name, car, and a PIN
3. Tap "Join Queue" when they need to charge
4. Get notified when it's their turn
5. Tap "Start Charging" → charge → "Stop Charging" when done

Residents can add it to their phone home screen (Share → Add to Home Screen) for quick access.
