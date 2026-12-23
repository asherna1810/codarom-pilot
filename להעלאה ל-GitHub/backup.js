/**
 * A copy of the wall's posts and the shared games in Google Drive (through server/drive-apps-script.gs),
 * so they survive a new publish: on Render every deploy starts with an empty disk.
 *
 * Turned on only where DATA_BACKUP=drive is set (the hosted server), so a test copy on a laptop never
 * overwrites the real data. DATA_BACKUP_PREFIX (optional) gives the files another name, for tests.
 *
 *   load()          the saved data, or null if there is none yet (or the backup is off). If Drive can't be
 *                   reached it keeps trying and does not answer, so an empty wall never replaces the real data
 *   read()          the saved data right now, one try; throws if Drive can't be reached
 *   schedule(json)  saves this data a few seconds later (many quick changes become one upload)
 *   flush()         saves what is waiting now (on shutdown)
 */
const DELAY_MS = 4000
const RETRY_MS = 30000
const LOAD_RETRY_MS = [1000, 2000, 5000, 10000, 15000]
const READY_WAIT_MS = 8000
// During a publish the old and the new server run side by side for a short while
const OVERLAP_MS = 5 * 60 * 1000
const CATCH_UP_MS = [20_000, 60_000, 150_000]

function createBackup(drive, name) {
  if (!drive) return { enabled: false, load: async () => null, read: async () => null, beforeSave: () => {}, schedule: () => {}, flush: async () => {} }
  let timer = null
  let pending = null
  let running = Promise.resolve()
  let latest = null // gives the data to save, after merging what another running server saved

  const push = () => {
    timer = null
    running = running.then(async () => {
      const json = pending
      pending = null
      if (json === null) return
      try {
        await drive.putData(name, latest ? await latest() : json)
      } catch (err) {
        console.error(`[backup] could not save ${name} to Google Drive, trying again soon: ${err.message}`)
        if (pending === null) pending = json
        if (!timer) timer = setTimeout(push, RETRY_MS)
      }
    })
    return running
  }

  return {
    enabled: true,
    async read() {
      const json = await drive.getData(name)
      return json ? JSON.parse(json) : null
    },
    async load() {
      for (let i = 0; ; i++) {
        try {
          return await this.read()
        } catch (err) {
          console.error(`[backup] could not read ${name} from Google Drive, trying again: ${err.message}`)
          await new Promise((r) => setTimeout(r, LOAD_RETRY_MS[Math.min(i, LOAD_RETRY_MS.length - 1)]))
        }
      }
    },
    beforeSave(fn) {
      latest = fn
    },
    schedule(json) {
      pending = json
      if (!timer) timer = setTimeout(push, DELAY_MS)
    },
    async flush() {
      if (timer) clearTimeout(timer)
      if (pending !== null) await push()
      else await running
    },
  }
}

/**
 * Keeps a list of items ({id, createdAt, …}) in step with its backup:
 *   loaded      settles once the list is back from the backup
 *   ready       express middleware: answers 503 instead of showing (or saving over) a list that isn't back yet
 *   removed(id) tells it an item was deleted here, so it is not brought back from an older copy
 * For the first minutes it also merges what the previous server saved while this one was starting.
 */
function keepInSync({ backup, label, valid, get, set, save }) {
  const started = Date.now()
  const gone = new Set()

  const loaded = (async () => {
    const saved = await backup.load()
    if (!Array.isArray(saved)) return
    set(saved.filter(valid))
    console.log(`[${label}] restored ${get().length} items from the Google Drive backup`)
  })()

  /** Adds items that are only in the backup; resolves to whether the backup needs saving again. */
  async function catchUp() {
    const saved = await backup.read()
    const theirs = Array.isArray(saved) ? saved.filter(valid) : []
    const mine = new Set(get().map((x) => x.id))
    const missing = theirs.filter((x) => !mine.has(x.id) && !gone.has(x.id))
    if (missing.length) {
      set([...get(), ...missing].sort((a, b) => b.createdAt - a.createdAt))
      console.log(`[${label}] added ${missing.length} items saved by the previous server`)
    }
    const known = new Set(theirs.map((x) => x.id))
    return missing.length > 0 || get().some((x) => !known.has(x.id)) || theirs.some((x) => gone.has(x.id))
  }

  if (backup.enabled) {
    backup.beforeSave(async () => {
      if (Date.now() - started < OVERLAP_MS) await catchUp()
      return JSON.stringify(get())
    })
    loaded.then(() => {
      for (const ms of CATCH_UP_MS) {
        setTimeout(() => {
          catchUp()
            .then((changed) => changed && save())
            .catch((err) => console.error(`[${label}] could not compare with the backup: ${err.message}`))
        }, ms).unref()
      }
    })
  }

  let done = false
  loaded.then(() => (done = true))
  const ready = async (_req, res, next) => {
    if (!done) {
      let timer
      await Promise.race([loaded, new Promise((r) => (timer = setTimeout(r, READY_WAIT_MS)))])
      clearTimeout(timer)
      if (!done) return res.status(503).json({ error: 'server' })
    }
    next()
  }
  return { loaded, ready, removed: (id) => gone.add(id) }
}

/** The visitor's address: behind the host's proxy req.ip is the proxy, the same for everyone. */
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip

module.exports = { createBackup, keepInSync, clientIp }
