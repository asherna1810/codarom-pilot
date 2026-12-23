/**
 * The district sharing wall ("שיתוף עשייה מחוזית – שבוע קודרום"): a Padlet-like board that lives
 * on this server. Posts are kept in data/wall/posts.json. Their pictures go to the district's Google
 * Drive folder when WALL_DRIVE_URL is set (see wallDrive.js), otherwise to data/wall/images on this
 * machine's disk. If Drive can't be reached, a picture is kept on the disk instead, so posting never fails.
 *
 *   GET    /wall/posts              -> { posts, maxImages, canModerate }
 *   POST   /wall/posts              {name?, school, authority, title, text, images: [dataUrl], links: [url], files: [{name, data}]} -> { post, token }
 *   PATCH  /wall/posts/:id          {school, authority, title, text, keep: [image paths], images: [dataUrl],
 *                                     links: [url], keepFiles: [file paths], files: [{name, data}]} -> { post }
 *   POST   /wall/posts/:id/like     -> { likes }
 *   DELETE /wall/posts/:id
 *
 * Editing and deleting are allowed to the post's author: the browser that made it (it holds the
 * secret token, sent as X-Wall-Token) or, with Google login on, the same school account from any
 * device. Any post may be deleted by moderators (WALL_MODERATORS, with Google login) and by whoever
 * types the manager's code (WALL_ADMIN_CODE):
 *   POST   /wall/admin              {code} -> { pass }, then sent as X-Wall-Admin
 *   GET    /wall/images/<file>      the pictures
 *   GET    /wall/files/<file>       the attached files (always downloaded, never shown in the browser)
 *
 * Attached files are only teaching files: PDF, Word, PowerPoint, Excel, Scratch (sb3), ScratchJr (sjr)
 * and micro:bit (hex). Their real type is checked from their first bytes, like the pictures.
 *
 * Pictures arrive already shrunk by the browser (see src/wall/wallApi.ts); the server only checks
 * them and refuses anything that is not a small JPEG, PNG or WebP.
 */
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const express = require('express')
const { createDrive } = require('./wallDrive')
const { keepInSync, clientIp } = require('./backup')

const MAX_IMAGES = 3
const MAX_IMAGE_BYTES = 900 * 1024
const LIMITS = { name: 20, school: 50, authority: 40, title: 70, text: 700 }
const MAX_POSTS = 2000
const POSTS_PER_WINDOW = 8 // per IP address
const WINDOW_MS = 10 * 60 * 1000
const MIN_ADMIN_CODE = 6
const PASS_MS = 8 * 60 * 60 * 1000
const MAX_WRONG_CODES = 20 // per WRONG_WINDOW_MS, from everyone together
const WRONG_WINDOW_MS = 15 * 60 * 1000
const MOVE_MS = 5 * 60 * 1000
const FILE_RE = /^[a-f0-9]{24}\.(jpg|png|webp)$/ // a picture on this server's disk
const DRIVE_RE = /^drive-([A-Za-z0-9_-]{10,100})\.(jpg|png|webp)$/ // a picture in Google Drive (its file id)
const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }

const MAX_FILES = 3
const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_LINKS = 5
const MAX_URL = 500
const ZIP = '504b0304'
const OLE = 'd0cf11e0a1b11ae1' // old Office files (doc, ppt, xls)
/** The files a post may carry: extension -> how its first bytes look, and its type. */
const FILE_TYPES = {
  pdf: { magic: (b) => b.subarray(0, 5).toString() === '%PDF-', mime: 'application/pdf' },
  docx: { magic: (b) => b.subarray(0, 4).toString('hex') === ZIP, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  pptx: { magic: (b) => b.subarray(0, 4).toString('hex') === ZIP, mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  xlsx: { magic: (b) => b.subarray(0, 4).toString('hex') === ZIP, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  doc: { magic: (b) => b.subarray(0, 8).toString('hex') === OLE, mime: 'application/msword' },
  ppt: { magic: (b) => b.subarray(0, 8).toString('hex') === OLE, mime: 'application/vnd.ms-powerpoint' },
  xls: { magic: (b) => b.subarray(0, 8).toString('hex') === OLE, mime: 'application/vnd.ms-excel' },
  sb3: { magic: (b) => b.subarray(0, 4).toString('hex') === ZIP, mime: 'application/octet-stream' },
  sjr: { magic: (b) => b.subarray(0, 4).toString('hex') === ZIP, mime: 'application/octet-stream' },
  // micro:bit: Intel HEX text, lines that start with ":"
  hex: { magic: (b) => b[0] === 0x3a && /^[:0-9A-Fa-f\r\n]+$/.test(b.subarray(0, 4096).toString('latin1')), mime: 'application/octet-stream' },
}
const EXTS = Object.keys(FILE_TYPES).join('|')
const ATTACH_RE = new RegExp(`^[a-f0-9]{24}\\.(${EXTS})$`) // a file on this server's disk
const DRIVE_ATTACH_RE = new RegExp(`^drive-([A-Za-z0-9_-]{10,100})\\.(${EXTS})$`) // a file in Google Drive

/** Plain one-line (or multi-line for text) string, without control characters, trimmed and cut. */
function clean(value, max, multiline = false) {
  if (typeof value !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  const bad = multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g
  return value.replace(bad, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max)
}

/** Decodes a data URL and checks the file's real type from its first bytes. */
function readImage(dataUrl) {
  const m = typeof dataUrl === 'string' && /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
  if (!m) return null
  const buf = Buffer.from(m[2], 'base64')
  if (buf.length < 100 || buf.length > MAX_IMAGE_BYTES) return null
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { buf, ext: 'jpg' }
  if (buf.subarray(0, 4).toString('hex') === '89504e47') return { buf, ext: 'png' }
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return { buf, ext: 'webp' }
  return null
}

/** Decodes an attached file ({name, data: dataUrl}); null if it isn't one of FILE_TYPES. */
function readFile(input) {
  if (!input || typeof input !== 'object') return null
  const name = clean(input.name, 80).replace(/[\\/:*?"<>|]/g, '-')
  const ext = (/\.([A-Za-z0-9]{2,4})$/.exec(name)?.[1] || '').toLowerCase()
  const type = FILE_TYPES[ext]
  const m = type && typeof input.data === 'string' && /^data:[^;,]*;base64,([A-Za-z0-9+/=]+)$/.exec(input.data)
  if (!m) return null
  const buf = Buffer.from(m[1], 'base64')
  if (buf.length < 16 || buf.length > MAX_FILE_BYTES || !type.magic(buf)) return null
  return { buf, ext, name, mime: type.mime }
}

/** Keeps only web links (http/https), without spaces, at most MAX_LINKS; null if one is not a link. */
function readLinks(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const raw of list.slice(0, MAX_LINKS)) {
    const value = clean(raw, MAX_URL)
    if (!value) continue
    let url
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`)
    } catch {
      return null
    }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.includes('.')) return null
    out.push(url.href)
  }
  return [...new Set(out)]
}

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex')

function createWall({ auth, dataDir, maxTotalMb, moderators, adminCode, drive: driveConfig, backup }) {
  const drive = driveConfig && driveConfig.url && driveConfig.secret ? createDrive(driveConfig) : null
  if (drive) {
    drive
      .ping()
      .then((folder) => console.log(`[wall] pictures go to the Google Drive folder "${folder}"`))
      .catch((err) => console.error(`[wall] Google Drive is not reachable, pictures will stay on this disk: ${err.message}`))
  }
  const imagesDir = path.join(dataDir, 'images')
  const filesDir = path.join(dataDir, 'files')
  fs.mkdirSync(filesDir, { recursive: true })
  const postsFile = path.join(dataDir, 'posts.json')
  fs.mkdirSync(imagesDir, { recursive: true })
  const maxTotalBytes = maxTotalMb * 1024 * 1024

  /** @type {{id:string,name:string,school:string,authority?:string,title:string,text:string,images:string[],links?:string[],files?:{file:string,name:string,size:number}[],likes:number,createdAt:number,editedAt?:number,tokenHash:string,authorEmail?:string,bytes:number,sizes?:Record<string,number>}[]} */
  let posts = []
  try {
    posts = JSON.parse(fs.readFileSync(postsFile, 'utf8'))
  } catch {
    /* first run: empty wall */
  }
  let usedBytes = posts.reduce((sum, p) => sum + (p.bytes || 0), 0)

  // After a new publish the disk is empty: take the posts back from the copy in Google Drive (backup.js)
  const sync = keepInSync({
    backup,
    label: 'wall',
    valid: (p) => p && typeof p.id === 'string' && Array.isArray(p.images),
    get: () => posts,
    set: (list) => {
      posts = list
      usedBytes = posts.reduce((sum, p) => sum + (p.bytes || 0), 0)
    },
    save: () => save(),
  })

  // Writes go one after another; each writes a temp file and renames it, so a crash never leaves half a file.
  let saving = Promise.resolve()
  const save = () => {
    saving = saving.then(async () => {
      const tmp = `${postsFile}.tmp`
      await fs.promises.writeFile(tmp, JSON.stringify(posts))
      await fs.promises.rename(tmp, postsFile)
      backup.schedule(JSON.stringify(posts))
    }).catch((err) => console.error('[wall] save failed:', err.message))
    return saving
  }

  const recent = new Map() // ip -> timestamps of recent posts
  const tooMany = (ip) => {
    const now = Date.now()
    const list = (recent.get(ip) || []).filter((t) => now - t < WINDOW_MS)
    recent.set(ip, list)
    if (list.length >= POSTS_PER_WINDOW) return true
    list.push(now)
    return false
  }

  const sessionOf = (req) => (auth.enabled ? auth.getSession(req.headers.cookie) : null)
  // The wall's managers type a code (WALL_ADMIN_CODE) and get a pass for a few hours. Passes live in
  // memory only: after a restart the code is typed again.
  const codeHash = adminCode && adminCode.length >= MIN_ADMIN_CODE ? hash(adminCode) : null
  if (adminCode && !codeHash) console.error(`[wall] WALL_ADMIN_CODE is too short (at least ${MIN_ADMIN_CODE} characters), ignoring it`)
  const passes = new Map() // hash of the pass -> when it ends
  let wrongCodes = [] // times of wrong codes, from anyone
  const hasPass = (req) => {
    const pass = String(req.headers['x-wall-admin'] || '')
    return Boolean(pass) && (passes.get(hash(pass)) || 0) > Date.now()
  }
  const isModerator = (req) => {
    if (hasPass(req)) return true
    const s = sessionOf(req)
    return Boolean(s && moderators.includes(s.email))
  }
  /** Is this request from the post's author? */
  const isAuthor = (req, post) => {
    const token = String(req.headers['x-wall-token'] || '')
    if (token && crypto.timingSafeEqual(Buffer.from(hash(token)), Buffer.from(post.tokenHash))) return true
    const s = sessionOf(req)
    return Boolean(s && post.authorEmail && s.email === post.authorEmail)
  }
  /** What the browser gets: never the token hash or the author's e-mail. */
  const publicPost = ({ tokenHash, bytes, sizes, authorEmail, ...p }, req) => ({
    ...p,
    images: p.images.map((f) => `/wall/images/${f}`),
    links: p.links || [],
    files: (p.files || []).map((f) => ({ url: `/wall/files/${f.file}`, name: f.name, size: f.size })),
    // Lets a signed-in author edit from another device too
    mine: Boolean(req && authorEmail && sessionOf(req)?.email === authorEmail),
  })

  /** Writes pictures to disk; on failure removes what it wrote and throws. */
  async function writeLocal(images) {
    const files = []
    try {
      for (const img of images) {
        const file = `${crypto.randomBytes(12).toString('hex')}.${img.ext}`
        await fs.promises.writeFile(path.join(imagesDir, file), img.buf)
        files.push(file)
      }
    } catch (err) {
      files.forEach((f) => fs.promises.unlink(path.join(imagesDir, f)).catch(() => {}))
      throw err
    }
    return files
  }
  /** Uploads pictures to Drive, named so they are easy to find there; on failure trashes what it uploaded and throws. */
  async function writeDrive(images, post) {
    const files = []
    const base = [post.authority, post.school, post.title].filter(Boolean).join(' · ').replace(/[\\/:*?"<>|]/g, '-')
    try {
      for (const [i, img] of images.entries()) {
        const id = await drive.save({
          buf: img.buf,
          mime: MIME[img.ext],
          name: `${base} (${i + 1}).${img.ext}`,
          description: `${post.name}${post.text ? ` · ${post.text}` : ''}`,
        })
        files.push(`drive-${id}.${img.ext}`)
      }
    } catch (err) {
      removeFiles(files)
      throw err
    }
    return files
  }
  /** Stores new pictures (Drive if set up, else disk) and returns their names and sizes. */
  async function writeImages(images, post) {
    let files
    if (drive && images.length) {
      try {
        files = await writeDrive(images, post)
      } catch (err) {
        console.error(`[wall] Drive upload failed, keeping the pictures on this disk: ${err.message}`)
      }
    }
    files = files || (await writeLocal(images))
    return { files, sizes: Object.fromEntries(files.map((f, i) => [f, images[i].buf.length])) }
  }
  /** Stores attached files (Drive if set up, else disk); returns [{file, name, size}]. */
  async function writeAttachments(list, post) {
    if (!list.length) return []
    const where = [post.authority, post.school, post.title].filter(Boolean).join(' · ').replace(/[\\/:*?"<>|]/g, '-')
    if (drive) {
      const done = []
      try {
        for (const f of list) {
          const id = await drive.save({ buf: f.buf, mime: f.mime, name: `${where} – ${f.name}`, description: `${post.name}` })
          done.push({ file: `drive-${id}.${f.ext}`, name: f.name, size: f.buf.length })
        }
        return done
      } catch (err) {
        removeAttachments(done)
        console.error(`[wall] Drive upload failed, keeping the files on this disk: ${err.message}`)
      }
    }
    const done = []
    try {
      for (const f of list) {
        const file = `${crypto.randomBytes(12).toString('hex')}.${f.ext}`
        await fs.promises.writeFile(path.join(filesDir, file), f.buf)
        done.push({ file, name: f.name, size: f.buf.length })
      }
    } catch (err) {
      removeAttachments(done)
      throw err
    }
    return done
  }
  const removeAttachments = (list) => {
    for (const { file } of list) {
      const d = DRIVE_ATTACH_RE.exec(file)
      if (d) drive?.trash(d[1]).catch((err) => console.error(`[wall] could not trash ${file} in Drive: ${err.message}`))
      else if (ATTACH_RE.test(file)) fs.promises.unlink(path.join(filesDir, file)).catch(() => {})
    }
  }

  const removeFiles = (files) => {
    for (const f of files) {
      const d = DRIVE_RE.exec(f)
      if (d) drive?.trash(d[1]).catch((err) => console.error(`[wall] could not trash ${f} in Drive: ${err.message}`))
      else if (FILE_RE.test(f)) fs.promises.unlink(path.join(imagesDir, f)).catch(() => {})
    }
  }
  /**
   * When Drive could not be reached, a picture or file stayed on this disk, which is wiped by the next
   * publish: moves such leftovers to Drive once it answers again.
   */
  let moving = null
  const moveToDrive = () => (moving ??= moveLeftovers().finally(() => (moving = null)))
  async function moveLeftovers() {
    if (!drive || !backup.enabled) return
    let moved = 0
    try {
      for (const post of [...posts]) {
        for (const f of post.images.filter((x) => FILE_RE.test(x))) {
          const buf = await fs.promises.readFile(path.join(imagesDir, f)).catch(() => null)
          if (!buf) continue
          const [name] = await writeDrive([{ buf, ext: f.split('.').pop() }], post)
          const i = post.images.indexOf(f)
          if (i < 0 || !posts.includes(post)) {
            removeFiles([name]) // removed meanwhile
            continue
          }
          post.images[i] = name
          post.sizes = { ...post.sizes, [name]: buf.length }
          delete post.sizes[f]
          moved++
        }
        for (const entry of (post.files || []).filter((x) => ATTACH_RE.test(x.file))) {
          const buf = await fs.promises.readFile(path.join(filesDir, entry.file)).catch(() => null)
          if (!buf) continue
          const ext = entry.file.split('.').pop()
          const id = await drive.save({ buf, mime: FILE_TYPES[ext].mime, name: `${post.school} · ${post.title} – ${entry.name}`.replace(/[\\/:*?"<>|]/g, '-'), description: post.name })
          entry.file = `drive-${id}.${ext}`
          moved++
        }
      }
    } catch (err) {
      console.error(`[wall] could not move leftovers to Drive yet: ${err.message}`)
    }
    if (moved) {
      console.log(`[wall] moved ${moved} files from this disk to Drive`)
      await save()
    }
  }
  if (backup.enabled) sync.loaded.then(() => setInterval(moveToDrive, MOVE_MS).unref())

  const fileSize = (f, post) => {
    if (post.sizes && f in post.sizes) return post.sizes[f]
    try {
      return fs.statSync(path.join(imagesDir, f)).size
    } catch {
      return 0
    }
  }

  const router = express.Router()
  // Nothing is answered before the posts are back from the backup
  router.use('/wall', sync.ready)

  // Pictures in Drive are shown through this server, so the folder itself is never exposed.
  router.get('/wall/images/:file', async (req, res, next) => {
    const d = DRIVE_RE.exec(req.params.file)
    if (!d) return next()
    if (!drive) return res.status(404).end()
    try {
      const { buf } = await drive.get(d[1])
      res.setHeader('Content-Type', MIME[d[2]])
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Cache-Control', 'public, max-age=2592000, immutable')
      res.end(buf)
    } catch (err) {
      console.error(`[wall] could not fetch ${req.params.file} from Drive: ${err.message}`)
      res.status(502).end()
    }
  })

  router.use(
    '/wall/images',
    (_req, res, next) => {
      res.setHeader('X-Content-Type-Options', 'nosniff')
      next()
    },
    express.static(imagesDir, { index: false, maxAge: '30d', immutable: true, dotfiles: 'deny' }),
  )

  // Attached files: always a download with the name it was uploaded with, never opened in the page.
  router.get('/wall/files/:file', async (req, res) => {
    const file = req.params.file
    const local = ATTACH_RE.exec(file)
    const remote = DRIVE_ATTACH_RE.exec(file)
    const entry = (local || remote) && posts.flatMap((p) => p.files || []).find((f) => f.file === file)
    if (!entry) return res.status(404).end()
    const ext = (local || remote)[local ? 1 : 2]
    res.setHeader('Content-Type', FILE_TYPES[ext].mime)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
    res.setHeader('Content-Disposition', `attachment; filename="codarom-file.${ext}"; filename*=UTF-8''${encodeURIComponent(entry.name)}`)
    res.setHeader('Cache-Control', 'public, max-age=2592000, immutable')
    if (local) {
      return res.sendFile(path.join(filesDir, file), (err) => err && !res.headersSent && res.status(404).end())
    }
    if (!drive) return res.status(404).end()
    try {
      res.end((await drive.get(remote[1])).buf)
    } catch (err) {
      console.error(`[wall] could not fetch ${file} from Drive: ${err.message}`)
      res.status(502).end()
    }
  })

  // The manager's code -> a pass that lets this browser delete any post
  router.post('/wall/admin', express.json({ limit: '1kb' }), (req, res) => {
    if (!codeHash) return res.status(404).json({ error: 'adminOff' })
    const now = Date.now()
    wrongCodes = wrongCodes.filter((t) => now - t < WRONG_WINDOW_MS)
    if (wrongCodes.length >= MAX_WRONG_CODES) return res.status(429).json({ error: 'codeRate' })
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : ''
    if (!crypto.timingSafeEqual(Buffer.from(hash(code)), Buffer.from(codeHash))) {
      wrongCodes.push(now)
      return res.status(403).json({ error: 'code' })
    }
    for (const [key, end] of passes) if (end <= now) passes.delete(key)
    const pass = crypto.randomBytes(24).toString('hex')
    passes.set(hash(pass), now + PASS_MS)
    console.log('[wall] a manager signed in with the code')
    res.json({ pass })
  })

  router.get('/wall/posts', (req, res) => {
    res.json({
      posts: posts.map((p) => publicPost(p, req)),
      maxImages: MAX_IMAGES,
      maxFiles: MAX_FILES,
      maxFileMb: MAX_FILE_BYTES / 1048576,
      maxLinks: MAX_LINKS,
      canModerate: isModerator(req),
    })
  })

  router.post('/wall/posts', express.json({ limit: '50mb' }), async (req, res) => {
    const session = sessionOf(req)
    if (auth.enabled && !session) return res.status(401).json({ error: 'login' })
    if (tooMany(clientIp(req))) return res.status(429).json({ error: 'rate' })
    if (posts.length >= MAX_POSTS) return res.status(507).json({ error: 'full' })

    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const name = session ? session.name : clean(body.name, LIMITS.name)
    const school = clean(body.school, LIMITS.school)
    const authority = clean(body.authority, LIMITS.authority)
    const title = clean(body.title, LIMITS.title)
    const text = clean(body.text, LIMITS.text, true)
    const rawImages = Array.isArray(body.images) ? body.images.slice(0, MAX_IMAGES) : []
    const images = rawImages.map(readImage)
    if (!name || !school || !authority || !title) return res.status(400).json({ error: 'missing' })
    if (images.some((i) => !i)) return res.status(400).json({ error: 'image' })
    const links = readLinks(body.links)
    if (!links) return res.status(400).json({ error: 'link' })
    const attached = (Array.isArray(body.files) ? body.files.slice(0, MAX_FILES) : []).map(readFile)
    if (attached.some((f) => !f)) return res.status(400).json({ error: 'file' })
    const bytes = images.reduce((sum, i) => sum + i.buf.length, 0) + attached.reduce((sum, f) => sum + f.buf.length, 0)
    if (usedBytes + bytes > maxTotalBytes) return res.status(507).json({ error: 'full' })

    let stored
    let files
    try {
      stored = await writeImages(images, { name, school, authority, title, text })
      files = await writeAttachments(attached, { name, school, authority, title })
    } catch (err) {
      if (stored) removeFiles(stored.files)
      console.error('[wall] upload write failed:', err.message)
      return res.status(500).json({ error: 'server' })
    }

    const token = crypto.randomBytes(24).toString('hex')
    const post = {
      id: crypto.randomBytes(8).toString('hex'),
      name,
      school,
      authority,
      title,
      text,
      images: stored.files,
      links,
      files,
      likes: 0,
      createdAt: Date.now(),
      tokenHash: hash(token),
      authorEmail: session ? session.email : undefined,
      bytes,
      sizes: stored.sizes,
    }
    posts.unshift(post)
    usedBytes += bytes
    await save()
    console.log(`[wall] new post "${title}" by ${name} (${school}), ${(bytes / 1024).toFixed(0)} KB, ${links.length} links, ${files.length} files`)
    res.status(201).json({ post: publicPost(post, req), token })
  })

  router.patch('/wall/posts/:id', express.json({ limit: '50mb' }), async (req, res) => {
    const post = posts.find((p) => p.id === req.params.id)
    if (!post) return res.status(404).json({ error: 'missing' })
    if (!isAuthor(req, post)) return res.status(403).json({ error: 'forbidden' })

    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const school = clean(body.school, LIMITS.school)
    const authority = clean(body.authority, LIMITS.authority)
    const title = clean(body.title, LIMITS.title)
    const text = clean(body.text, LIMITS.text, true)
    if (!school || !authority || !title) return res.status(400).json({ error: 'missing' })
    // Pictures to keep are named by the paths the browser was given; anything else is dropped.
    const keepPaths = new Set(Array.isArray(body.keep) ? body.keep.map(String) : [])
    const keep = post.images.filter((f) => keepPaths.has(`/wall/images/${f}`))
    const drop = post.images.filter((f) => !keep.includes(f))
    const rawImages = Array.isArray(body.images) ? body.images.slice(0, MAX_IMAGES - keep.length) : []
    const added = rawImages.map(readImage)
    if (added.some((i) => !i)) return res.status(400).json({ error: 'image' })
    const links = readLinks(body.links)
    if (!links) return res.status(400).json({ error: 'link' })
    // Attached files work like the pictures: keep the ones named by their paths, add the new ones
    const keepFilePaths = new Set(Array.isArray(body.keepFiles) ? body.keepFiles.map(String) : [])
    const oldFiles = post.files || []
    const keepFiles = oldFiles.filter((f) => keepFilePaths.has(`/wall/files/${f.file}`))
    const dropFiles = oldFiles.filter((f) => !keepFiles.includes(f))
    const attached = (Array.isArray(body.files) ? body.files.slice(0, MAX_FILES - keepFiles.length) : []).map(readFile)
    if (attached.some((f) => !f)) return res.status(400).json({ error: 'file' })
    const addedBytes = added.reduce((sum, i) => sum + i.buf.length, 0) + attached.reduce((sum, f) => sum + f.buf.length, 0)
    const droppedBytes = drop.reduce((sum, f) => sum + fileSize(f, post), 0) + dropFiles.reduce((sum, f) => sum + f.size, 0)
    if (usedBytes - droppedBytes + addedBytes > maxTotalBytes) return res.status(507).json({ error: 'full' })

    let stored
    let files
    try {
      stored = await writeImages(added, { name: post.name, school, authority, title, text })
      files = await writeAttachments(attached, { name: post.name, school, authority, title })
    } catch (err) {
      if (stored) removeFiles(stored.files)
      console.error('[wall] upload write failed:', err.message)
      return res.status(500).json({ error: 'server' })
    }
    const sizes = Object.fromEntries(keep.map((f) => [f, fileSize(f, post)]))
    Object.assign(post, {
      school,
      authority,
      title,
      text,
      images: [...keep, ...stored.files],
      links,
      files: [...keepFiles, ...files],
      editedAt: Date.now(),
    })
    post.sizes = { ...sizes, ...stored.sizes }
    post.bytes = Math.max(0, (post.bytes || 0) - droppedBytes + addedBytes)
    usedBytes += addedBytes - droppedBytes
    await save()
    removeFiles(drop)
    removeAttachments(dropFiles)
    console.log(`[wall] edited "${title}"`)
    res.json({ post: publicPost(post, req) })
  })

  const liked = new Map() // `${ip}:${id}` -> true, so one device can't pump the count
  router.post('/wall/posts/:id/like', async (req, res) => {
    const post = posts.find((p) => p.id === req.params.id)
    if (!post) return res.status(404).json({ error: 'missing' })
    const key = `${clientIp(req)}:${post.id}`
    if (!liked.has(key)) {
      liked.set(key, true)
      post.likes += 1
      await save()
    }
    res.json({ likes: post.likes })
  })

  router.delete('/wall/posts/:id', async (req, res) => {
    const i = posts.findIndex((p) => p.id === req.params.id)
    if (i < 0) return res.status(404).json({ error: 'missing' })
    const post = posts[i]
    const own = isAuthor(req, post)
    if (!own && !isModerator(req)) return res.status(403).json({ error: 'forbidden' })
    posts.splice(i, 1)
    sync.removed(post.id)
    usedBytes -= post.bytes || 0
    await save()
    removeFiles(post.images)
    removeAttachments(post.files || [])
    console.log(`[wall] deleted "${post.title}"${own ? '' : ' (moderator)'}`)
    res.json({ ok: true })
  })

  return {
    router,
    flush: async () => {
      await moveToDrive()
      await backup.flush()
    },
    stats: () => ({ posts: posts.length, megabytes: +(usedBytes / 1048576).toFixed(1), pictures: drive ? 'google-drive' : 'disk' }),
  }
}

module.exports = { createWall }
