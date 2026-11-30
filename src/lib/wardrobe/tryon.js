// Virtual try-on (client side). Storage layout in the private "wardrobe" bucket ({uid} = getOwnerId()):
//   {uid}/me/photo.jpg                owner Photo 1
//   {uid}/me/photo2.jpg               owner Photo 2 (optional)
//   {uid}/tryons/{key}.png            generated look
//   {uid}/tryons/{key}.error.json     last failure message
//   {uid}/tryons/{key}.pending.json   generation in progress (stage: generating | verifying | regenerating)
//   {uid}/tryons/{key}.candidate.png  first image while it is reviewed (server-side working file)
//   {uid}/tryons/{key}.meta.json      { verified: pass|failed|retried|unverified, issues }
//   {uid}/me/body.json                { text, updatedAt } "how my body should look in try-ons" (top-priority rule)
// key must match netlify/functions/_lib/tryon.js → tryOnKey(). Photo 2 keys end in "-p2".
// (Photo 1 keys are the plain hash, so looks created before Photo 2 existed still resolve.)
// Outfit-card previews use the full key + "-pv" ({key}-pv.png): medium quality, never reviewed, not in My looks.
import { supabase } from 'Lib/supabase'
import { callFn, ApiError } from './api'
import { BUCKET, getOwnerId, getSignedUrls } from './data'

const PHOTO_FILES = { 1: 'photo.jpg', 2: 'photo2.jpg' }
export const PHOTO_SLOTS = [1, 2]
const URL_TTL = 3600
const POLL_MS = 4000
const POLL_MAX_MS = 6 * 60 * 1000 // generate + review + one corrected retry can take a few minutes
const PENDING_STALE_MS = 15 * 60 * 1000
const BODY_FILE = 'body.json'
export const MAX_BODY_NOTE = 1000
const LOOK_PNG_RE = /^(?:[0-9a-f]{32}(?:-p2)?)\.png$/ // full looks only (not *-pv previews / *.candidate.png / test-*)
const PREVIEW_SUFFIX = '-pv'

function bucket() {
  return supabase.storage.from(BUCKET)
}

function fail(error, fallback) {
  const msg = (error && error.message) || fallback
  return new Error(/bucket not found/i.test(msg) ? 'Wardrobe storage is not set up yet. Run supabase/004-wardrobe.sql.' : msg)
}

async function signedUrl(path) {
  const { data, error } = await bucket().createSignedUrl(path, URL_TTL)
  if (error || !data) throw fail(error, 'Could not load the image.')
  return data.signedUrl
}

function slotOf(photo) {
  return Number(photo) === 2 ? 2 : 1
}

/**
 * Stable key for a set of item ids + owner photo: first 32 hex chars of
 * sha256(sorted unique ids joined by ","), plus "-p2" for Photo 2, plus "-pv" for a preview.
 */
export async function tryOnKey(itemIds, photo = 1, preview = false) {
  const ids = Array.from(new Set((itemIds || []).map((x) => String(x).trim().toLowerCase()))).sort()
  const bytes = new TextEncoder().encode(ids.join(','))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  const hex = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
  return `${slotOf(photo) === 2 ? `${hex}-p2` : hex}${preview ? PREVIEW_SUFFIX : ''}`
}

/** Which owner photo a look key was made from (1 | 2). */
export function photoOfKey(key) {
  return /-p2(?:-pv)?$/.test(key || '') ? 2 : 1
}

// ---------------------------------------------------------------- owner photo

/** Both owner photos: { 1: { path, url, updatedAt } | null, 2: ... }. */
export async function getOwnerPhotos() {
  const uid = await getOwnerId()
  const { data, error } = await bucket().list(`${uid}/me`, { search: 'photo', limit: 20 })
  if (error) throw fail(error, 'Could not check your photos.')
  const out = { 1: null, 2: null }
  await Promise.all(
    PHOTO_SLOTS.map(async (slot) => {
      const obj = (data || []).find((o) => o.name === PHOTO_FILES[slot])
      if (!obj) return
      const path = `${uid}/me/${PHOTO_FILES[slot]}`
      out[slot] = { slot, path, url: await signedUrl(path), updatedAt: obj.updated_at || obj.created_at || null }
    })
  )
  return out
}

/** Returns { path, url, updatedAt } or null if that photo slot is empty. */
export async function getOwnerPhoto(photo = 1) {
  return (await getOwnerPhotos())[slotOf(photo)]
}

export async function uploadOwnerPhoto(blob, photo = 1) {
  const slot = slotOf(photo)
  const uid = await getOwnerId()
  const path = `${uid}/me/${PHOTO_FILES[slot]}`
  const { error } = await bucket().upload(path, blob, { contentType: 'image/jpeg', cacheControl: '60', upsert: true })
  if (error) throw fail(error, 'Could not save your photo.')
  return { slot, path, url: await signedUrl(path), updatedAt: new Date().toISOString() }
}

export async function deleteOwnerPhoto(photo = 1) {
  const uid = await getOwnerId()
  const { error } = await bucket().remove([`${uid}/me/${PHOTO_FILES[slotOf(photo)]}`])
  if (error) throw fail(error, 'Could not delete your photo.')
}

// ---------------------------------------------------------------- body note

/** { text, updatedAt } — the owner's "how my body should look in try-ons" note ('' when not set). */
export async function getBodyNote() {
  const uid = await getOwnerId()
  const { data: list, error: listError } = await bucket().list(`${uid}/me`, { search: 'body', limit: 10 })
  if (listError) throw fail(listError, 'Could not load your body note.')
  if (!(list || []).some((o) => o.name === BODY_FILE)) return { text: '', updatedAt: null }
  const { data, error } = await bucket().download(`${uid}/me/${BODY_FILE}`)
  if (error || !data) throw fail(error, 'Could not load your body note.')
  try {
    const json = JSON.parse(await data.text())
    return { text: typeof json.text === 'string' ? json.text : '', updatedAt: json.updatedAt || null }
  } catch (e) {
    return { text: '', updatedAt: null }
  }
}

/** Saves (or, when empty, removes) {uid}/me/body.json. Used verbatim as the top-priority try-on rule. */
export async function saveBodyNote(text) {
  const uid = await getOwnerId()
  const path = `${uid}/me/${BODY_FILE}`
  const clean = String(text || '').trim().slice(0, MAX_BODY_NOTE)
  if (!clean) {
    const { error } = await bucket().remove([path])
    if (error) throw fail(error, 'Could not save your body note.')
    return { text: '', updatedAt: null }
  }
  const updatedAt = new Date().toISOString()
  const blob = new Blob([JSON.stringify({ text: clean, updatedAt })], { type: 'application/json' })
  const { error } = await bucket().upload(path, blob, { contentType: 'application/json', cacheControl: '0', upsert: true })
  if (error) throw fail(error, 'Could not save your body note.')
  return { text: clean, updatedAt }
}

// ---------------------------------------------------------------- garment colour sampling

const SAMPLE_PX = 160
const IMAGE_TIMEOUT_MS = 8000

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    const timer = setTimeout(() => reject(new Error('timeout')), IMAGE_TIMEOUT_MS)
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      clearTimeout(timer)
      resolve(img)
    }
    img.onerror = () => {
      clearTimeout(timer)
      reject(new Error('load failed'))
    }
    img.src = url
  })
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b)
  return sorted[sorted.length >> 1]
}

const toHex = (rgb) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`

/**
 * Robust dominant colour of a garment photo: per-channel median of the central 50% region, after
 * dropping pixels close to the background (estimated as the median colour of the image border).
 * Throws on a CORS-tainted canvas (caller skips the hint).
 */
export function dominantHex(img) {
  const scale = Math.min(1, SAMPLE_PX / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height))
  const w = Math.max(1, Math.round((img.naturalWidth || img.width) * scale))
  const h = Math.max(1, Math.round((img.naturalHeight || img.height) * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  ctx.drawImage(img, 0, 0, w, h)
  const { data } = ctx.getImageData(0, 0, w, h) // SecurityError if tainted
  const px = (x, y) => {
    const i = (y * w + x) * 4
    return [data[i], data[i + 1], data[i + 2], data[i + 3]]
  }

  const ring = Math.max(1, Math.round(Math.min(w, h) * 0.04))
  const border = [[], [], []]
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (x >= ring && x < w - ring && y >= ring && y < h - ring) continue
      const p = px(x, y)
      for (let c = 0; c < 3; c += 1) border[c].push(p[c])
    }
  }
  const bg = border.map(median)

  const central = []
  for (let y = Math.floor(h / 4); y < Math.ceil((h * 3) / 4); y += 1) {
    for (let x = Math.floor(w / 4); x < Math.ceil((w * 3) / 4); x += 1) {
      const p = px(x, y)
      if (p[3] > 200) central.push(p)
    }
  }
  if (!central.length) return null
  const far = central.filter((p) => Math.hypot(p[0] - bg[0], p[1] - bg[1], p[2] - bg[2]) > 40)
  // Garment fills the frame or matches the background: use the whole centre.
  const pick = far.length >= central.length * 0.1 ? far : central
  return toHex([0, 1, 2].map((c) => median(pick.map((p) => p[c]))))
}

/** { itemId: '#rrggbb' } sampled from each item's photo. Never throws (CORS / load errors → item skipped). */
export async function sampleColorHints(itemIds) {
  try {
    if (typeof document === 'undefined') return {}
    const ids = Array.from(new Set((itemIds || []).map((x) => String(x).trim().toLowerCase())))
    if (!ids.length) return {}
    const { data: rows, error } = await supabase.from('wardrobe_items').select('id,image_path').in('id', ids)
    if (error || !rows) return {}
    const urls = await getSignedUrls(rows.map((r) => r.image_path))
    const out = {}
    await Promise.all(
      rows.map(async (r) => {
        try {
          const url = urls[r.image_path]
          if (!url) return
          const hex = dominantHex(await loadImage(url))
          if (hex && /^#[0-9a-f]{6}$/.test(hex)) out[String(r.id).toLowerCase()] = hex
        } catch (e) {
          // tainted canvas / load failure: no hint for this item
        }
      })
    )
    return out
  } catch (e) {
    return {}
  }
}

// ---------------------------------------------------------------- looks

// The search is a name prefix, so a Photo 1 key also lists its -p2 / -pv siblings (up to ~16 files).
async function listKeyFiles(uid, key) {
  const { data, error } = await bucket().list(`${uid}/tryons`, { search: key, limit: 50 })
  if (error) throw fail(error, 'Could not check the look.')
  return data || []
}

function statusIn(list, key) {
  const find = (suffix) => list.find((o) => o.name === `${key}${suffix}`) || null
  return { png: find('.png'), error: find('.error.json'), pending: find('.pending.json') }
}

/** Status of one look: { png, error, pending } (storage objects or null). */
async function lookStatus(uid, key) {
  return statusIn(await listKeyFiles(uid, key), key)
}

const stamp = (o) => (o ? o.updated_at || o.created_at || '' : '')
const isFresh = (o) => !!o && Date.now() - Date.parse(stamp(o)) < PENDING_STALE_MS

// Signed URLs of finished looks / previews seen in this page session (key -> { url, at }), so cards that
// remount (tab switch, new suggestions with the same outfit) show their picture instantly.
const URL_CACHE_MS = 50 * 60 * 1000
const urlCache = new Map()

function remember(look) {
  if (look && look.key && look.url) urlCache.set(look.key, { look, at: Date.now() })
  return look
}

/** A recently signed look for this key, or null. */
export function cachedLook(key) {
  const hit = urlCache.get(key)
  if (!hit || Date.now() - hit.at > URL_CACHE_MS) return null
  return hit.look
}

/** Cached look for these items + photo slot. Also reports an in-flight generation (pending). */
export async function findLook(itemIds, photo = 1) {
  const uid = await getOwnerId()
  const slot = slotOf(photo)
  const key = await tryOnKey(itemIds, slot)
  const s = await lookStatus(uid, key)
  const pendingFresh = isFresh(s.pending)
  if (s.png) {
    const path = `${uid}/tryons/${key}.png`
    remember({ key, photo: slot, path, url: await signedUrl(path), updatedAt: stamp(s.png) })
    return { ...cachedLook(key), pending: pendingFresh }
  }
  return { key, photo: slot, path: null, url: null, pending: pendingFresh }
}

/**
 * Everything an outfit card needs for one photo, from ONE storage listing:
 * { fullKey, previewKey, full, fullPending, preview, previewPending, previewError }
 * full / preview = { key, photo, path, url, updatedAt } or null; *Pending = started-at ms of a fresh
 * generation (0 when none); previewError = last preview failure message or null.
 */
export async function getCardLook(itemIds, photo = 1) {
  const uid = await getOwnerId()
  const slot = slotOf(photo)
  const fullKey = await tryOnKey(itemIds, slot)
  const previewKey = `${fullKey}${PREVIEW_SUFFIX}`
  const list = await listKeyFiles(uid, fullKey)
  const f = statusIn(list, fullKey)
  const pv = statusIn(list, previewKey)
  const since = (o) => (isFresh(o) ? Date.parse(o.created_at || stamp(o)) || Date.now() : 0)
  const look = async (key, obj) => {
    if (!obj) return null
    const path = `${uid}/tryons/${key}.png`
    return remember({ key, photo: slot, path, url: await signedUrl(path), updatedAt: stamp(obj) })
  }
  const full = await look(fullKey, f.png)
  const preview = full ? null : await look(previewKey, pv.png)
  let previewError = null
  if (!full && !preview && !pv.pending && pv.error) {
    try {
      const { data } = await bucket().download(`${uid}/tryons/${previewKey}.error.json`)
      previewError = (data && JSON.parse(await data.text()).error) || null
    } catch (e) {
      // unreadable: fall back to the generic text
    }
    previewError = previewError || 'The preview failed.'
  }
  return { fullKey, previewKey, full, fullPending: since(f.pending), preview, previewPending: since(pv.pending), previewError }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** Short user-facing text for a server stage: "Generating…", "Checking it matches you…", "Fixing: belly shape, colour…". */
export function stageText(stage, issues) {
  if (stage === 'verifying') return 'Checking it matches you…'
  if (stage === 'regenerating') {
    const areas = (issues || [])
      .map((x) => String(x).split(':')[0].trim().toLowerCase())
      .filter((x) => x && x.length <= 30)
    const list = Array.from(new Set(areas)).slice(0, 3).join(', ')
    return list ? `Fixing: ${list}…` : 'Fixing a few details…'
  }
  return 'Generating…'
}

/** Polls wardrobe-tryon-status every 4s (up to ~6 min) until the look is done or failed. */
async function pollStatus(key, isCancelled, onStage) {
  const uid = await getOwnerId()
  const deadline = Date.now() + POLL_MAX_MS
  let transientErrors = 0
  while (Date.now() < deadline) {
    await sleep(POLL_MS)
    if (isCancelled && isCancelled()) return null
    let res
    try {
      res = await callFn('wardrobe-tryon-status', { key }, { timeoutMs: 20000 })
      transientErrors = 0
    } catch (e) {
      // Network blips / gateway timeouts: keep polling a few times before giving up.
      if (e instanceof ApiError && (e.status === 0 || e.status >= 502) && transientErrors < 3) {
        transientErrors += 1
        continue
      }
      throw e
    }
    if (res.status === 'done') {
      const path = `${uid}/tryons/${key}.png`
      return remember({ key, photo: photoOfKey(key), path, url: await signedUrl(path), updatedAt: new Date().toISOString() })
    }
    if (res.status === 'error') throw new Error(res.error || 'Generating the look failed.')
    if (res.status === 'none') throw new Error('The generation was lost. Please try again.')
    if (res.status === 'pending' && onStage) onStage(res.stage || 'generating', res.issues || [])
  }
  throw new Error('Still not ready after 6 minutes. Reopen this outfit\'s try-on later to pick it up, or try again.')
}

// In-flight generations by key: { promise, subs }. Callers for the same key (several cards showing the same
// outfit, a card and the full try-on sheet, a remounted card) share ONE start request and ONE status poll.
// The poll stops (resolves null) once every subscriber is cancelled; the entry is dropped when it settles.
const runs = new Map()

function joinRun(key, sub, work) {
  let run = runs.get(key)
  if (!run) {
    const subs = new Set([sub])
    const alive = (s) => !(s.isCancelled && s.isCancelled())
    const allCancelled = () => ![...subs].some(alive)
    const onStage = (stage, issues) =>
      subs.forEach((s) => {
        if (s.onStage && alive(s)) s.onStage(stage, issues)
      })
    run = { subs }
    run.promise = Promise.resolve()
      .then(() => work(allCancelled, onStage))
      .finally(() => {
        if (runs.get(key) === run) runs.delete(key)
      })
    runs.set(key, run)
  } else {
    run.subs.add(sub)
  }
  return run.promise
}

/** True while this page is starting / polling a generation for this key. */
export function isRunning(key) {
  return runs.has(key)
}

/**
 * Starts a try-on via wardrobe-tryon-start (OpenAI background response), then polls
 * wardrobe-tryon-status. With resumeOnly it just resumes polling an in-flight generation.
 * preview: the quick outfit-card picture (key + "-pv", medium quality, no review).
 * Joins an in-flight run for the same key instead of starting / polling twice.
 */
export async function generateLook({ itemIds, outfitName, photo = 1, isCancelled, resumeOnly = false, onStage, preview = false }) {
  const slot = slotOf(photo)
  const key = await tryOnKey(itemIds, slot, preview)
  return joinRun(key, { isCancelled, onStage }, async (allCancelled, stage) => {
    if (!resumeOnly) {
      // Re-sampled on every start (incl. Regenerate); not part of the cache key.
      const colorHints = await sampleColorHints(itemIds)
      const body = { itemIds, outfitName, key, photo: slot, colorHints }
      if (preview) body.preview = true
      await callFn('wardrobe-tryon-start', body, { timeoutMs: 30000 })
      stage('generating', [])
    }
    return pollStatus(key, allCancelled, stage)
  })
}

// TEMP: test image button — remove after dashboard check
export async function generateTestImage({ isCancelled } = {}) {
  const res = await callFn('wardrobe-tryon-start', { mode: 'test' }, { timeoutMs: 30000 })
  return pollStatus(res.key, isCancelled)
}

/** All saved looks (both photo slots), newest first: [{ key, photo, path, url, updatedAt }]. */
export async function listLooks() {
  const uid = await getOwnerId()
  const { data, error } = await bucket().list(`${uid}/tryons`, {
    limit: 200,
    sortBy: { column: 'updated_at', order: 'desc' },
  })
  if (error) throw fail(error, 'Could not load your looks.')
  const pngs = (data || []).filter((o) => LOOK_PNG_RE.test(o.name))
  if (pngs.length === 0) return []
  const paths = pngs.map((o) => `${uid}/tryons/${o.name}`)
  const { data: urls, error: urlError } = await bucket().createSignedUrls(paths, URL_TTL)
  if (urlError) throw fail(urlError, 'Could not load your looks.')
  const byPath = {}
  ;(urls || []).forEach((u) => {
    if (u && u.signedUrl) byPath[u.path] = u.signedUrl
  })
  return pngs.map((o, i) => ({
    key: o.name.replace(/\.png$/, ''),
    photo: photoOfKey(o.name.replace(/\.png$/, '')),
    path: paths[i],
    url: byPath[paths[i]] || null,
    updatedAt: stamp(o),
  }))
}

export async function deleteLook(key) {
  const uid = await getOwnerId()
  const dir = `${uid}/tryons/${key}`
  const { error } = await bucket().remove([
    `${dir}.png`,
    `${dir}.error.json`,
    `${dir}.pending.json`,
    `${dir}.meta.json`,
    `${dir}.candidate.png`,
  ])
  if (error) throw fail(error, 'Could not delete the look.')
}

/** Download or share a look image. Returns 'shared' | 'downloaded'. */
export async function saveOrShareLook(url, { share = false, name = 'my-look' } = {}) {
  const res = await fetch(url)
  if (!res.ok) throw new Error('Could not fetch the image.')
  const blob = await res.blob()
  const file = typeof File !== 'undefined' ? new File([blob], `${name}.png`, { type: 'image/png' }) : null
  if (share && file && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'My look' })
      return 'shared'
    } catch (e) {
      if (e && e.name === 'AbortError') return 'cancelled'
      throw new Error('Sharing failed.')
    }
  }
  const objectUrl = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = objectUrl
  a.download = `${name}.png`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(objectUrl), 5000)
  return 'downloaded'
}

export function canShareFiles() {
  if (typeof navigator === 'undefined' || !navigator.canShare || typeof File === 'undefined') return false
  try {
    return navigator.canShare({ files: [new File([new Blob(['x'])], 'x.png', { type: 'image/png' })] })
  } catch (e) {
    return false
  }
}
