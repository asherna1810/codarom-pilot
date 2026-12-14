/**
 * School login with Google (Google Workspace domain only).
 *
 * Flow:
 *   1. Login screen sends the student to  GET /auth/google/start?user=<username>
 *   2. We redirect to Google with  login_hint=<username>@<domain>  (email pre-filled, the student
 *      only types the password) and  hd=<domain>  (Google shows only school accounts).
 *   3. Google sends them back to  GET /auth/google/callback.  We exchange the code, VERIFY the
 *      ID token's signature + audience, and require  hd === domain  and a verified email.
 *      (hd in the URL is only a UI hint; this server-side check is what actually enforces it.)
 *   4. We read the school from the account's organization profile (People API, filled by the
 *      Workspace admin: department, or else the organization's name), when SCHOOL_FROM_GOOGLE is on.
 *   5. We create a session (random id in an HttpOnly cookie) and send them back to the game.
 *
 * If GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set, Google login is disabled and the
 * game falls back to "demo mode" (type any name).
 */
const crypto = require('crypto')
const express = require('express')
const { OAuth2Client } = require('google-auth-library')

const SESSION_COOKIE = 'cr_session'
const STATE_COOKIE = 'cr_oauth_state'
const SESSION_TTL_MS = 8 * 60 * 60 * 1000 // one school day
const MAX_NAME_LENGTH = 20
const MAX_SCHOOL_LENGTH = 50
const ORG_SCOPE = 'https://www.googleapis.com/auth/user.organization.read'
const USERNAME_RE = /^[a-z0-9._-]{1,64}$/

function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return out
}

/**
 * The school written in the account's Workspace profile, or null. Admins usually keep it in
 * "department" (מחלקה); some put it in the organization's name. Never fails the login.
 */
async function fetchSchool(accessToken) {
  try {
    const res = await fetch('https://people.googleapis.com/v1/people/me?personFields=organizations', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) {
      console.warn(`[auth] no school: People API answered ${res.status}`)
      return null
    }
    const orgs = (await res.json()).organizations || []
    // The admin's directory entry first, then the primary one, then any
    const rank = (o) => (o.metadata?.source?.type === 'DOMAIN_PROFILE' ? 0 : o.metadata?.primary ? 1 : 2)
    for (const o of [...orgs].sort((a, b) => rank(a) - rank(b))) {
      const school = String(o.department || o.name || '').replace(/[\u0000-\u001f]/g, '').trim()
      if (school) return school.slice(0, MAX_SCHOOL_LENGTH)
    }
    return null
  } catch (err) {
    console.warn('[auth] no school:', err.message)
    return null
  }
}

function createAuth({ clientId, clientSecret, domain, clientUrl, serverUrl, schoolFromGoogle = true }) {
  const enabled = Boolean(clientId && clientSecret && domain)
  const redirectUri = `${serverUrl}/auth/google/callback`
  const oauth = enabled ? new OAuth2Client(clientId, clientSecret, redirectUri) : null
  const secure = clientUrl.startsWith('https://')
  const cookieAttrs = (maxAgeSec) => `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`

  /** sessionId -> { name, email, school, expires }. In memory: a server restart logs everyone out. */
  const sessions = new Map()

  function getSession(cookieHeader) {
    const id = parseCookies(cookieHeader)[SESSION_COOKIE]
    const s = id && sessions.get(id)
    if (!s) return null
    if (s.expires < Date.now()) {
      sessions.delete(id)
      return null
    }
    return s
  }

  const backToGame = (res, error) => res.redirect(error ? `${clientUrl}/?auth_error=${error}` : `${clientUrl}/`)

  const router = express.Router()

  // Tells the login screen whether to show the Google flow or demo mode.
  router.get('/auth/config', (_req, res) => res.json({ google: enabled, domain: enabled ? domain : null }))

  router.get('/auth/google/start', (req, res) => {
    if (!enabled) return res.status(404).send('Google login is not configured')
    const user = String(req.query.user || '').trim().toLowerCase()
    if (!USERNAME_RE.test(user)) return backToGame(res, 'username')
    const state = crypto.randomBytes(24).toString('hex') // CSRF protection for the callback
    res.setHeader('Set-Cookie', `${STATE_COOKIE}=${state}; ${cookieAttrs(600)}`)
    res.redirect(
      oauth.generateAuthUrl({
        scope: ['openid', 'email', 'profile', ...(schoolFromGoogle ? [ORG_SCOPE] : [])],
        state,
        hd: domain,
        login_hint: `${user}@${domain}`,
      }),
    )
  })

  router.get('/auth/google/callback', async (req, res) => {
    if (!enabled) return res.status(404).end()
    const cookies = parseCookies(req.headers.cookie)
    const clearState = `${STATE_COOKIE}=; ${cookieAttrs(0)}`
    if (!req.query.state || req.query.state !== cookies[STATE_COOKIE]) {
      res.setHeader('Set-Cookie', clearState)
      return backToGame(res, 'failed')
    }
    try {
      const { tokens } = await oauth.getToken(String(req.query.code || ''))
      const ticket = await oauth.verifyIdToken({ idToken: tokens.id_token, audience: clientId })
      const p = ticket.getPayload() || {}
      const email = String(p.email || '').toLowerCase()
      if (p.hd !== domain || !p.email_verified || !email.endsWith(`@${domain}`)) {
        console.warn(`[auth] rejected non-school account: ${email || 'unknown'}`)
        res.setHeader('Set-Cookie', clearState)
        return backToGame(res, 'domain')
      }
      const name = String(p.name || p.given_name || email.split('@')[0]).trim().slice(0, MAX_NAME_LENGTH)
      const school = schoolFromGoogle && tokens.access_token ? await fetchSchool(tokens.access_token) : null
      const id = crypto.randomBytes(32).toString('hex')
      sessions.set(id, { name, email, school, expires: Date.now() + SESSION_TTL_MS })
      res.setHeader('Set-Cookie', [clearState, `${SESSION_COOKIE}=${id}; ${cookieAttrs(SESSION_TTL_MS / 1000)}`])
      console.log(`[auth] ${email} logged in${school ? ` (${school})` : ' (no school in the profile)'}`)
      backToGame(res)
    } catch (err) {
      console.error('[auth] Google callback failed:', err.message)
      res.setHeader('Set-Cookie', clearState)
      backToGame(res, 'failed')
    }
  })

  // Who am I? Used by the game on load to skip the login screen when already signed in.
  router.get('/auth/me', (req, res) => {
    const s = getSession(req.headers.cookie)
    if (!s) return res.status(401).json({ ok: false })
    res.json({ ok: true, name: s.name, email: s.email, school: s.school || null })
  })

  router.post('/auth/logout', (req, res) => {
    const id = parseCookies(req.headers.cookie)[SESSION_COOKIE]
    if (id) sessions.delete(id)
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; ${cookieAttrs(0)}`)
    res.json({ ok: true })
  })

  return { router, enabled, getSession }
}

module.exports = { createAuth }
