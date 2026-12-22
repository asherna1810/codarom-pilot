/**
 * Codarom – sharing wall pictures in Google Drive, and a backup of the wall's posts and the shared games.
 *
 * This script runs under the Google account that owns the Drive folder. The Codarom server sends it
 * the pictures of the "שיתוף עשייה מחוזית – שבוע קודרום" wall; the script saves them (and the files attached to posts) in the folder,
 * gives them back to the server for display, and moves deleted ones to the trash.
 *
 * Setup (once), at https://script.google.com with the account that owns the folder:
 *   1. New project → paste this whole file instead of the sample code → put the folder's id in
 *      SETUP_FOLDER_ID below (the part of its link after /folders/ and before ?) → Save.
 *   2. Choose the function "checkSetup" → Run → approve the permissions. It saves the folder id and
 *      makes a secret, and the log shows both: copy the secret into WALL_DRIVE_SECRET in server/.env.
 *   3. Deploy → New deployment → type "Web app":
 *        Execute as: Me      Who has access: Anyone
 *      → Deploy → copy the Web app URL (ends with /exec) into WALL_DRIVE_URL in server/.env.
 *
 * "Anyone" only means the server can reach the script without signing in: every request must carry
 * the SECRET, and the script touches only files inside FOLDER_ID.
 */

var SETUP_FOLDER_ID = '' // used once by checkSetup(); after that the id lives in the Script Properties

// Pictures, and the teaching files a post may attach (PDF, Office, Scratch sb3, ScratchJr sjr, micro:bit hex).
// The Codarom server checks every file's real type before it sends it here.
var ALLOWED_TYPES = [
  'image/jpeg', 'image/png', 'image/webp',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/msword', 'application/vnd.ms-powerpoint', 'application/vnd.ms-excel',
  'application/octet-stream'
]

function doPost(e) {
  try {
    var props = PropertiesService.getScriptProperties()
    var secret = props.getProperty('SECRET')
    var req = JSON.parse(e.postData.contents)
    if (!secret || req.secret !== secret) return reply({ error: 'forbidden' })
    var folder = DriveApp.getFolderById(props.getProperty('FOLDER_ID'))

    if (req.action === 'ping') return reply({ folder: folder.getName() })

    if (req.action === 'save') {
      if (ALLOWED_TYPES.indexOf(req.mime) < 0) return reply({ error: 'bad type' })
      var blob = Utilities.newBlob(Utilities.base64Decode(req.data), req.mime, String(req.name || 'picture').slice(0, 200))
      var file = folder.createFile(blob)
      if (req.description) file.setDescription(String(req.description).slice(0, 900))
      return reply({ id: file.getId() })
    }

    // The wall's posts and the shared games, kept as JSON files in a "codarom-data" sub-folder, so they
    // survive when the server is rebuilt (each publish on Render starts with an empty disk).
    if (req.action === 'putData' || req.action === 'getData') {
      var name = String(req.name || '')
      if (!/^[a-z0-9-]{1,60}\.json$/.test(name)) return reply({ error: 'bad name' })
      var data = dataFolder(folder)
      var found = data.getFilesByName(name)
      var existing = found.hasNext() ? found.next() : null
      if (req.action === 'getData') return reply({ json: existing ? existing.getBlob().getDataAsString('UTF-8') : null })
      if (typeof req.json !== 'string' || req.json.length > 20 * 1024 * 1024) return reply({ error: 'bad data' })
      if (existing) existing.setContent(req.json)
      else data.createFile(name, req.json, 'application/json')
      return reply({ ok: true })
    }

    if (req.action === 'get' || req.action === 'trash') {
      var f = DriveApp.getFileById(req.id)
      if (!inFolder(f, folder.getId())) return reply({ error: 'not in the wall folder' })
      if (req.action === 'trash') {
        f.setTrashed(true) // still restorable from the Drive trash for 30 days
        return reply({ ok: true })
      }
      var b = f.getBlob()
      return reply({ mime: b.getContentType(), data: Utilities.base64Encode(b.getBytes()) })
    }

    return reply({ error: 'unknown action' })
  } catch (err) {
    return reply({ error: String(err && err.message ? err.message : err) })
  }
}

function dataFolder(folder) {
  var it = folder.getFoldersByName('codarom-data')
  return it.hasNext() ? it.next() : folder.createFolder('codarom-data')
}

function inFolder(file, folderId) {
  var parents = file.getParents()
  while (parents.hasNext()) if (parents.next().getId() === folderId) return true
  return false
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON)
}

/**
 * Run this once from the editor: it asks for the permissions, saves the folder id, makes the secret
 * the Codarom server must send, and shows whether the folder is found.
 */
function checkSetup() {
  var props = PropertiesService.getScriptProperties()
  if (SETUP_FOLDER_ID) props.setProperty('FOLDER_ID', SETUP_FOLDER_ID)
  if (!props.getProperty('FOLDER_ID')) throw new Error('Put the folder id in SETUP_FOLDER_ID first')
  if (!props.getProperty('SECRET')) props.setProperty('SECRET', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''))
  var folder = DriveApp.getFolderById(props.getProperty('FOLDER_ID'))
  Logger.log('OK – the wall pictures will be saved in the folder: ' + folder.getName())
  Logger.log('WALL_DRIVE_SECRET=' + props.getProperty('SECRET'))
}
