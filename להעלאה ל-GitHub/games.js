/**
 * "משחקי קידודרום שאתם יצרתם": links to the games that students and teachers built (for example
 * in the Vibe Coding workshop with Yaela), shared in the Kidodrom door so everyone can play them.
 * Kept in data/games/games.json. Only links, no files.
 *
 *   GET    /games            -> { games, hosts }
 *   POST   /games            {name, school, title, url} -> { game, token }
 *   DELETE /games/:id        (the browser that shared it: X-Games-Token; or a moderator)
 *   POST   /games/:id/play   counts a play -> { plays }
 *
 * The link must lead to one of the known game-building sites (ALLOWED_HOSTS), over https, so the
 * door only ever opens real games and not any site on the internet.
 */
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const express = require('express')

const LIMITS = { name: 20, school: 50, title: 50, url: 500 }
const MAX_GAMES = 1000
const PER_WINDOW = 30 // new games per IP address (a whole school often shares one address)
const WINDOW_MS = 10 * 60 * 1000

/** Sites where the games are made and shared; a link must be on one of them (or a sub-domain). */
const ALLOWED_HOSTS = [
  'lovable.app',
  'gemini.google.com',
  'g.co',
  'sites.google.com',
  'github.io',
  'scratch.mit.edu',
  'makecode.microbit.org',
  'arcade.makecode.com',
  'chatgpt.site',
  'claude.site',
  'claude.ai',
  'netlify.app',
  'vercel.app',
  'web.app',
  'firebaseapp.com',
  'replit.app',
  'canva.site',
  'genially.com',
  'wordwall.net',
  'code.org',
]
const hostAllowed = (host) => ALLOWED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))

function clean(value, max) {
  if (typeof value !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
}

/** A https link to an allowed site, or null. */
function readUrl(raw) {
  const value = clean(raw, LIMITS.url)
  if (!value) return null
  let url
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`)
  } catch {
    return null
  }
  if (url.protocol === 'http:') url.protocol = 'https:'
  if (url.protocol !== 'https:' || url.username || url.password) return null
  if (!hostAllowed(url.hostname.toLowerCase())) return null
  return url.href
}

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex')

function createGames({ auth, dataDir, moderators, backup }) {
  fs.mkdirSync(dataDir, { recursive: true })
  const gamesFile = path.join(dataDir, 'games.json')
  /** @type {{id:string,name:string,school:string,title:string,url:string,plays:number,createdAt:number,tokenHash:string,authorEmail?:string}[]} */
  let games = []
  try {
    games = JSON.parse(fs.readFileSync(gamesFile, 'utf8'))
  } catch {
    /* first run: no games yet */
  }

  // After a new publish the disk is empty: take the games back from the copy in Google Drive (backup.js)
  const loaded = (async () => {
    const saved = await backup.load()
    if (!Array.isArray(saved)) return
    games = saved.filter((g) => g && typeof g.id === 'string' && typeof g.url === 'string' && typeof g.title === 'string')
    await fs.promises.writeFile(gamesFile, JSON.stringify(games)).catch(() => {})
    console.log(`[games] restored ${games.length} games from the Google Drive backup`)
  })()

  let saving = Promise.resolve()
  const save = () => {
    saving = saving
      .then(async () => {
        const tmp = `${gamesFile}.tmp`
        await fs.promises.writeFile(tmp, JSON.stringify(games))
        await fs.promises.rename(tmp, gamesFile)
        backup.schedule(JSON.stringify(games))
      })
      .catch((err) => console.error('[games] save failed:', err.message))
    return saving
  }

  const recent = new Map()
  const tooMany = (ip) => {
    const now = Date.now()
    const list = (recent.get(ip) || []).filter((t) => now - t < WINDOW_MS)
    recent.set(ip, list)
    if (list.length >= PER_WINDOW) return true
    list.push(now)
    return false
  }

  const sessionOf = (req) => (auth.enabled ? auth.getSession(req.headers.cookie) : null)
  const isModerator = (req) => {
    const s = sessionOf(req)
    return Boolean(s && moderators.includes(s.email))
  }
  const isAuthor = (req, game) => {
    const token = String(req.headers['x-games-token'] || '')
    if (token && crypto.timingSafeEqual(Buffer.from(hash(token)), Buffer.from(game.tokenHash))) return true
    const s = sessionOf(req)
    return Boolean(s && game.authorEmail && s.email === game.authorEmail)
  }
  const publicGame = ({ tokenHash, authorEmail, ...g }) => g

  const router = express.Router()
  router.use('/games', (_req, _res, next) => loaded.then(() => next(), next))
  router.use('/games', express.json({ limit: '8kb' }))

  router.get('/games', (_req, res) => {
    res.json({ games: games.map(publicGame), hosts: ALLOWED_HOSTS })
  })

  router.post('/games', async (req, res) => {
    const body = req.body || {}
    const session = sessionOf(req)
    const name = clean(session?.name || body.name, LIMITS.name)
    const school = clean(body.school, LIMITS.school)
    const title = clean(body.title, LIMITS.title)
    if (!name || !title) return res.status(400).json({ error: 'missing' })
    const url = readUrl(body.url)
    if (!url) return res.status(400).json({ error: 'link' })
    if (games.some((g) => g.url === url)) return res.status(409).json({ error: 'exists' })
    if (games.length >= MAX_GAMES) return res.status(507).json({ error: 'full' })
    // Behind a hosting proxy (Render) the student's address is the first one in X-Forwarded-For
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip
    if (tooMany(ip)) return res.status(429).json({ error: 'rate' })

    const token = crypto.randomBytes(24).toString('hex')
    const game = {
      id: crypto.randomBytes(8).toString('hex'),
      name,
      school,
      title,
      url,
      plays: 0,
      createdAt: Date.now(),
      tokenHash: hash(token),
      ...(session?.email ? { authorEmail: session.email } : {}),
    }
    games.unshift(game)
    await save()
    console.log(`[games] new game "${title}" (${new URL(url).hostname}) from ${school || 'no school'}`)
    res.json({ game: publicGame(game), token })
  })

  router.delete('/games/:id', async (req, res) => {
    const game = games.find((g) => g.id === req.params.id)
    if (!game) return res.status(404).json({ error: 'missing' })
    if (!isAuthor(req, game) && !isModerator(req)) return res.status(403).json({ error: 'forbidden' })
    games = games.filter((g) => g !== game)
    await save()
    res.json({ ok: true })
  })

  router.post('/games/:id/play', async (req, res) => {
    const game = games.find((g) => g.id === req.params.id)
    if (!game) return res.status(404).json({ error: 'missing' })
    game.plays = (game.plays || 0) + 1
    save()
    res.json({ plays: game.plays })
  })

  return { router, flush: () => backup.flush(), stats: () => ({ games: games.length }) }
}

module.exports = { createGames, ALLOWED_HOSTS }
