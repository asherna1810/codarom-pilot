/**
 * Keeps the sharing wall's pictures in a Google Drive folder instead of on this server's disk.
 *
 * The server talks to a small Google Apps Script web app (server/drive-apps-script.gs) that runs
 * under the folder owner's Google account. Only this server knows the script's address and secret,
 * so the folder's link never reaches the participants' browsers: the wall shows the pictures through
 * /wall/images/… on this server.
 *
 * Set in server/.env:  WALL_DRIVE_URL=<the web app's /exec address>  WALL_DRIVE_SECRET=<same as in the script>
 */
const TIMEOUT_MS = 30_000
const CACHE_BYTES = 60 * 1024 * 1024 // recently shown pictures kept in memory, so Drive isn't asked every time

function createDrive({ url, secret }) {
  async function call(body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // Apps Script reads the raw body
      body: JSON.stringify({ secret, ...body }),
      redirect: 'follow', // the script answers with a redirect to its result
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const text = await res.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error(`Drive script answered ${res.status} with something that isn't JSON (is it deployed for "Anyone"?)`)
    }
    if (data.error) throw new Error(`Drive script: ${data.error}`)
    return data
  }

  // A small least-recently-used cache: Map keeps insertion order, the oldest is dropped first.
  const cache = new Map()
  let cached = 0
  const remember = (id, entry) => {
    cache.set(id, entry)
    cached += entry.buf.length
    for (const [key, old] of cache) {
      if (cached <= CACHE_BYTES) break
      cache.delete(key)
      cached -= old.buf.length
    }
  }

  return {
    /** Checks the connection; resolves to the folder's name. */
    async ping() {
      return (await call({ action: 'ping' })).folder
    },
    /** Uploads a picture; resolves to its Drive file id. */
    async save({ buf, mime, name, description }) {
      const { id } = await call({ action: 'save', data: buf.toString('base64'), mime, name, description })
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{10,100}$/.test(id)) throw new Error('Drive script returned no file id')
      return id
    },
    async get(id) {
      const hit = cache.get(id)
      if (hit) {
        cache.delete(id) // move to the newest end
        cache.set(id, hit)
        return hit
      }
      const { data, mime } = await call({ action: 'get', id })
      const entry = { buf: Buffer.from(data, 'base64'), mime }
      remember(id, entry)
      return entry
    },
    /** Saves a JSON backup file (posts, games) in the folder's "codarom-data" sub-folder, replacing the old one. */
    async putData(name, json) {
      await call({ action: 'putData', name, json })
    },
    /** The JSON backup file's text, or null if there is none yet. */
    async getData(name) {
      return (await call({ action: 'getData', name })).json
    },
    /** Moves the picture to the Drive trash (it can still be restored there for 30 days). */
    async trash(id) {
      const hit = cache.get(id)
      if (hit) {
        cache.delete(id)
        cached -= hit.buf.length
      }
      await call({ action: 'trash', id })
    },
  }
}

module.exports = { createDrive }
