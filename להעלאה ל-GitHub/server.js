/**
 * CodeRoom multiplayer server.
 *
 * Clients send:   'join' {name (nickname), school, position:[x,y,z], rotY}   once after connecting
 *                 'move' {x,y,z,rotY,anim}   whenever they move (client-throttled)
 *                 'say'  {phrase}   a ready-made speech bubble id (see PHRASE_IDS)
 * Server sends:   'state' { [socketId]: Player }   to everyone, at most TICK_RATE times/second,
 *                                                  and only when something changed.
 *                 'say'  {id, phrase}   to everyone, when a player says a phrase.
 *
 * The server never trusts client numbers blindly: every value is type-checked and clamped.
 */
const http = require('http')
const express = require('express')
const cors = require('cors')
const { Server } = require('socket.io')
const path = require('path')
const { createAuth } = require('./auth')
const { createWall } = require('./wall')
const { createGames } = require('./games')
const { createDrive } = require('./wallDrive')
const { createBackup } = require('./backup')

// The packaged pilot puts the built site in server/site and runs everything from this one server.
const SITE_DIR = path.join(__dirname, 'site')
const STANDALONE = require('fs').existsSync(path.join(SITE_DIR, 'index.html'))
// SERVER_PORT, not PORT: in development tools like Vite's launcher set PORT for the web server.
// The standalone package also honours PORT, which hosting services set.
const PORT = Number(process.env.SERVER_PORT) || (STANDALONE && Number(process.env.PORT)) || 3001
// Comma-separated list of allowed web origins, e.g. "http://localhost:5173".
// Unset = allow any origin (handy in a classroom LAN during development).
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN ? process.env.CLIENT_ORIGIN.split(',') : true
const CLIENT_URL = (process.env.CLIENT_URL || 'http://localhost:5173').replace(/\/$/, '')
const SERVER_PUBLIC_URL = (process.env.SERVER_PUBLIC_URL || `http://localhost:${Number(process.env.SERVER_PORT) || 3001}`).replace(/\/$/, '')
const TICK_RATE = 20
const WORLD_HALF = 40 // must match WORLD_HALF_SIZE in src/controls.ts
const MAX_NAME_LENGTH = 20 // must match MAX_NAME_LENGTH in src/useStore.ts
const HOODIE_COLORS = ['#ff9ccf', '#7ee0b8', '#ffd27e', '#7cc4ff', '#ff9f7a', '#9cf5c4', '#f0a8ff', '#a8b8ff']

/** @type {Map<string, {id:string,name:string,color:string,x:number,y:number,z:number,rotY:number,anim:number}>} */
const players = new Map()
let dirty = false
let colorCursor = 0

const clampNumber = (value, min, max, fallback) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback

/** A display name: plain text, no control characters, trimmed, length-limited. */
/** The speech bubbles players may send (src/chat.ts PHRASES). */
const PHRASE_IDS = new Set(['hi', 'morning', 'week', 'luck', 'thanks', 'bravo'])
const SAY_GAP_MS = 1500
const MAX_SCHOOL_LENGTH = 40

function readName(value, fallback, max = MAX_NAME_LENGTH) {
  if (typeof value !== 'string') return fallback
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
  return clean || fallback
}

/** Copies only valid, clamped fields from untrusted client data. Accepts {x,y,z} or {position:[x,y,z]}. */
function readPose(data, prev) {
  const raw = data && typeof data === 'object' ? data : {}
  const d = Array.isArray(raw.position) ? { ...raw, x: raw.position[0], y: raw.position[1], z: raw.position[2] } : raw
  return {
    x: clampNumber(d.x, -WORLD_HALF, WORLD_HALF, prev.x),
    y: clampNumber(d.y, -5, 50, prev.y),
    z: clampNumber(d.z, -WORLD_HALF, WORLD_HALF, prev.z),
    rotY: clampNumber(d.rotY, -1000, 1000, prev.rotY),
    anim: clampNumber(d.anim, 0, 1, 0),
  }
}

const auth = createAuth({
  clientId: process.env.GOOGLE_CLIENT_ID,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  domain: (process.env.ALLOWED_DOMAIN || '').trim().toLowerCase(),
  clientUrl: CLIENT_URL,
  serverUrl: SERVER_PUBLIC_URL,
  // Read the school from the account's Workspace profile (asks for one more permission)
  schoolFromGoogle: process.env.SCHOOL_FROM_GOOGLE !== 'false',
})

const app = express()
// credentials: true lets the game send the login cookie to this server.
app.use(cors({ origin: CLIENT_ORIGIN, credentials: true }))
app.use(auth.router)

// A copy of the wall's posts and the shared games in Google Drive, so a new publish doesn't wipe them.
// Only where DATA_BACKUP=drive (the hosted server); see backup.js.
const backupDrive =
  process.env.DATA_BACKUP === 'drive' && process.env.WALL_DRIVE_URL && process.env.WALL_DRIVE_SECRET
    ? createDrive({ url: process.env.WALL_DRIVE_URL, secret: process.env.WALL_DRIVE_SECRET })
    : null
const backupPrefix = (process.env.DATA_BACKUP_PREFIX || '').toLowerCase().replace(/[^a-z0-9-]/g, '')
console.log(backupDrive ? '[backup] posts and games are backed up to Google Drive' : '[backup] off (no DATA_BACKUP=drive)')

// The district sharing wall: posts on this server (server/data/wall), pictures in Google Drive or on this disk.
const wall = createWall({
  auth,
  dataDir: process.env.WALL_DIR || path.join(__dirname, 'data', 'wall'),
  maxTotalMb: Number(process.env.WALL_MAX_MB) || 500,
  moderators: (process.env.WALL_MODERATORS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
  // The code that lets the wall's managers delete any post (at least 6 characters; empty = off)
  adminCode: (process.env.WALL_ADMIN_CODE || '').trim(),
  // Pictures in the district's Google Drive folder (server/drive-apps-script.gs); empty = this disk
  drive: { url: process.env.WALL_DRIVE_URL, secret: process.env.WALL_DRIVE_SECRET },
  backup: createBackup(backupDrive, `${backupPrefix}codarom-wall-posts.json`),
})
app.use(wall.router)

// Games that students and teachers built, shared as links in the Kidodrom door (server/data/games)
const games = createGames({
  auth,
  dataDir: process.env.GAMES_DIR || path.join(__dirname, 'data', 'games'),
  moderators: (process.env.WALL_MODERATORS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
  backup: createBackup(backupDrive, `${backupPrefix}codarom-games.json`),
})
app.use(games.router)

// Before the host stops this server (a new publish), save the last changes to Drive.
let stopping = false
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    if (stopping) return
    stopping = true
    console.log(`[backup] ${signal}: saving the last changes before stopping`)
    await Promise.race([Promise.all([wall.flush(), games.flush()]), new Promise((r) => setTimeout(r, 20000))])
    process.exit(0)
  })
}

// Standalone (packaged) mode: this server also serves the game itself, on the same address.
if (STANDALONE) {
  app.use(express.static(SITE_DIR, { extensions: ['html'] }))
  app.get('*', (req, res, next) => (req.accepts('html') ? res.sendFile(path.join(SITE_DIR, 'index.html')) : next()))
}

app.get('/', (_req, res) => res.json({ ok: true, players: players.size, googleLogin: auth.enabled, wall: wall.stats() }))

const httpServer = http.createServer(app)
const io = new Server(httpServer, { cors: { origin: CLIENT_ORIGIN, credentials: true } })

// With Google login on, only signed-in students may connect, and their name comes
// from the verified Google account, never from what the browser sends.
io.use((socket, next) => {
  if (!auth.enabled) return next()
  const session = auth.getSession(socket.handshake.headers.cookie)
  if (!session) return next(new Error('unauthorized'))
  socket.data.user = session
  next()
})

io.on('connection', (socket) => {
  socket.on('join', (data) => {
    const existing = players.get(socket.id)
    const color = existing ? existing.color : HOODIE_COLORS[colorCursor++ % HOODIE_COLORS.length]
    const start = existing || { x: 0, y: 0, z: 0, rotY: 0 }
    const verified = socket.data.user
    // Everyone shows a nickname; a signed-in student's real name stays in the server log
    const fallback = existing ? existing.name : verified ? verified.name.split(/\s+/)[0] : `שחקן ${socket.id.slice(0, 4)}`
    const name = readName(data && data.name, fallback)
    const school = readName(data && data.school, '', MAX_SCHOOL_LENGTH)
    players.set(socket.id, { id: socket.id, name, school, color, ...readPose(data, start) })
    dirty = true
    console.log(`[join] ${name}${verified ? ` (${verified.name})` : ''}${school ? ` · ${school}` : ''} / ${socket.id} (${players.size} online)`)
  })

  // Ready-made speech bubbles only (no free text), at most one every SAY_GAP_MS per player
  socket.on('say', (data) => {
    const phrase = data && data.phrase
    if (!players.has(socket.id) || !PHRASE_IDS.has(phrase)) return
    const now = Date.now()
    if (now - (socket.data.lastSay || 0) < SAY_GAP_MS) return
    socket.data.lastSay = now
    io.emit('say', { id: socket.id, phrase })
  })

  socket.on('move', (data) => {
    const player = players.get(socket.id)
    if (!player) return // must 'join' first
    Object.assign(player, readPose(data, player))
    dirty = true
  })

  socket.on('disconnect', () => {
    const player = players.get(socket.id)
    if (player && players.delete(socket.id)) {
      dirty = true
      console.log(`[leave] ${player.name} / ${socket.id} (${players.size} online)`)
    }
  })
})

// Batch updates: one 'state' broadcast per tick instead of one per move event.
setInterval(() => {
  if (!dirty) return
  dirty = false
  io.emit('state', Object.fromEntries(players))
}, 1000 / TICK_RATE)

httpServer.listen(PORT, () => {
  console.log(`Codarom multiplayer server listening on http://localhost:${PORT}`)
  console.log(auth.enabled ? `Google login ON (domain: ${process.env.ALLOWED_DOMAIN})` : 'Google login OFF (demo mode: no GOOGLE_CLIENT_ID/SECRET in server/.env)')
})
