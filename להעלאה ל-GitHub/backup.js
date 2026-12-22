/**
 * A copy of the wall's posts and the shared games in Google Drive (through server/drive-apps-script.gs),
 * so they survive a new publish: on Render every deploy starts with an empty disk.
 *
 * Turned on only where DATA_BACKUP=drive is set (the hosted server), so a test copy on a laptop never
 * overwrites the real data. DATA_BACKUP_PREFIX (optional) gives the files another name, for tests.
 *
 *   load()          the saved data, or null if there is none (or the backup is off / Drive can't be reached)
 *   schedule(json)  saves this data a few seconds later (many quick changes become one upload)
 *   flush()         saves what is waiting now (on shutdown)
 */
const DELAY_MS = 4000
const RETRY_MS = 30000

function createBackup(drive, name) {
  if (!drive) return { enabled: false, load: async () => null, schedule: () => {}, flush: async () => {} }
  let timer = null
  let pending = null
  let running = Promise.resolve()

  const push = () => {
    timer = null
    running = running.then(async () => {
      const json = pending
      pending = null
      if (json === null) return
      try {
        await drive.putData(name, json)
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
    async load() {
      try {
        const json = await drive.getData(name)
        return json ? JSON.parse(json) : null
      } catch (err) {
        console.error(`[backup] could not read ${name} from Google Drive: ${err.message}`)
        return null
      }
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

module.exports = { createBackup }
