// Virtual try-on core: OpenAI Responses API in BACKGROUND mode with the image_generation tool,
// driven by two short synchronous Netlify functions (legacy plans: no background functions, 10s limit).
//
//   wardrobe-tryon-start  → downloads photos (user token), POST /v1/responses {background:true}, writes pending.json
//   wardrobe-tryon-status → reads pending.json (never trusts a client responseId), GET /v1/responses/{id};
//                           on completion uploads the PNG and DELETEs the stored OpenAI response.
//
// Storage protocol (private "wardrobe" bucket, all as the USER so RLS applies):
//   {uid}/me/photo.jpg               owner Photo 1 (uploaded by the client)
//   {uid}/me/photo2.jpg              owner Photo 2 (optional, e.g. with specs instead of sunglasses)
//   {uid}/me/body.json               { text, updatedAt } owner's "how my body should look" note (top-priority rule)
//   {uid}/tryons/{key}.pending.json  { responseId, startedAt, mode, photo, stage, prompt, tool, photoPath, garments,
//                                      bodyNote, retried, issues } while OpenAI is working
//   {uid}/tryons/{key}.candidate.png first image while it is being verified (removed when finished)
//   {uid}/tryons/{key}.png           result (upsert)
//   {uid}/tryons/{key}.meta.json     { verified: pass|failed|retried|unverified, issues, at }
//   {uid}/tryons/{key}.error.json    { error, code, at } on failure (removed on start / success)
//
// Stages (pending.stage): generating → verifying → done (pass)
//                                     → regenerating (ONE retry with the reviewer's corrections) → done
// Every step is one short OpenAI call (create / GET / DELETE) so each status call stays well under 10s.
// TRYON_VERIFY=off disables verification. Test mode and previews never verify.
// key = first 32 hex chars of sha256(sorted unique lower-case item ids joined by ","), or "test-<ms>".
// Photo 2 looks use the same hash + "-p2" (Photo 1 keys are unchanged, so existing looks still resolve).
// Previews (start { preview: true }): the full key + "-pv" (e.g. "<hash>-pv", "<hash>-p2-pv"): same prompt and
// image model, quality OPENAI_PREVIEW_QUALITY (default medium), no review and no retry. Shown on outfit cards only.
const crypto = require('crypto')
const { HttpError } = require('./http')
const { storageClient } = require('./storage')
const { stylistModel, outputOf, parseJson } = require('./jobs')

const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses'
// Mainline model: OPENAI_TRYON_MODEL, else the stylist's model (OPENAI_STYLIST_MODEL / jobs.DEFAULT_MODEL,
// gpt-6-astra — listed as a supported mainline model in the image_generation tool guide, verified 2026-11-30).
// The same model reviews the result (vision + structured output).
// Image model verified 2026-11-30 (developers.openai.com/api/docs/models/gpt-image-2.5-sunburst):
// "Our most capable model for image generation and editing" — "for workflows where editing precision matters
// most"; listed in the image_generation tool guide. (gpt-image-2.6-* is Image API only, not the Responses tool.)
// gpt-image-2+ always process inputs at high fidelity (input_fidelity must be omitted).
const DEFAULT_IMAGE_MODEL = 'gpt-image-2.5-sunburst'
const MAX_ITEMS = 6
const PENDING_FRESH_MS = 15 * 60 * 1000
const HEX_RE = /^#[0-9a-f]{6}$/i
const MAX_BODY_NOTE = 1000
const MAX_ISSUES = 6
const OPENAI_TIMEOUT_MS = 6000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const KEY_RE = /^(?:[0-9a-f]{32}(?:-p2)?(?:-pv)?|test-\d{10,16})$/
const PHOTO_FILES = { 1: 'photo.jpg', 2: 'photo2.jpg' }
const CATEGORY_ORDER = ['top', 'outerwear', 'bottom', 'shoes', 'accessory']
const TEST_PROMPT =
  'Generate a flat-lay product photo of a folded navy oxford shirt, beige chinos and white sneakers on a light wooden surface, soft daylight.'

function tryonModel() {
  return (process.env.OPENAI_TRYON_MODEL || '').trim() || stylistModel()
}

function imageModel() {
  return (process.env.OPENAI_IMAGE_MODEL || '').trim() || DEFAULT_IMAGE_MODEL
}

// 'high' by default: xhigh roughly doubles render time (twice per look when the review asks for a retry).
// OPENAI_IMAGE_QUALITY=xhigh|max brings it back on Sunburst/Flare (2.5+).
function defaultQuality() {
  return 'high'
}

// Auto previews on outfit cards: cheaper and faster than a full look (which also gets reviewed).
function previewQuality() {
  return (process.env.OPENAI_PREVIEW_QUALITY || '').trim() || 'medium'
}

function verifyEnabled() {
  return !/^(off|false|0|no)$/i.test((process.env.TRYON_VERIFY || '').trim())
}

const REASONING_MODEL_RE = /^(gpt-5|gpt-6|gpt-7|o\d)/i
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

// Low reasoning keeps each step fast: the mainline model only forwards our prompt to the image tool,
// and the reviewer compares images (vision), which gains little from long reasoning.
// OPENAI_TRYON_EFFORT overrides both (low|medium|high|xhigh|max).
function tryonReasoning(model) {
  if (!REASONING_MODEL_RE.test(model)) return null
  const env = (process.env.OPENAI_TRYON_EFFORT || '').trim().toLowerCase()
  return { effort: EFFORTS.includes(env) ? env : 'low' }
}

function normaliseIds(ids) {
  return Array.from(new Set((ids || []).map((x) => String(x).trim().toLowerCase()))).sort()
}

/** Must match src/lib/wardrobe/tryon.js → tryOnKey(). Photo 1 keeps the original formula; previews add "-pv". */
function tryOnKey(itemIds, photo = 1, preview = false) {
  const hash = crypto.createHash('sha256').update(normaliseIds(itemIds).join(',')).digest('hex').slice(0, 32)
  return `${photo === 2 ? `${hash}-p2` : hash}${preview ? '-pv' : ''}`
}

function parsePhoto(v) {
  if (v === undefined || v === null || v === '') return 1
  const n = Number(v)
  if (n === 1 || n === 2) return n
  throw new HttpError(400, 'photo must be 1 or 2.')
}

// Reads width/height from JPEG (SOF marker) or PNG (IHDR) bytes. Returns null if unknown.
function imageSize(buf) {
  if (!buf || buf.length < 24) return null
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
  }
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null
  let i = 2
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null
    const marker = buf[i + 1]
    if (marker === 0xff) {
      i += 1
      continue
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    const len = buf.readUInt16BE(i + 2)
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
    i += 2 + len
  }
  return null
}

// Output size matching the owner photo's orientation (portrait if unknown).
function sizeFor(dims) {
  if (!dims || !dims.width || !dims.height) return '1024x1536'
  const r = dims.width / dims.height
  if (r > 1.15) return '1536x1024'
  if (r < 0.87) return '1024x1536'
  return '1024x1024'
}

function describe(item) {
  const bits = [item.category, item.subcategory, (item.colors || []).join('/'), item.pattern]
    .filter((x) => x && String(x).trim())
    .join(', ')
  const desc = item.description ? ` — ${String(item.description).slice(0, 160)}` : ''
  return `${bits || 'garment'}${desc}`
}

// Construction details the image model tends to "normalise" away (e.g. every collar becomes a
// standard shirt collar, every bottom becomes generic pants). Spelled out as must-keep rules.
const DETAIL_RULES = [
  [/mandarin|band collar|chinese collar|nehru|stand[- ]?(up )?collar|grandad/, 'MANDARIN (band / Chinese) collar: a short stand-up band around the neck with NO fold-down collar points and NO lapels. Do not draw a regular shirt collar.'],
  [/button[- ]down/, 'button-down collar: collar points fastened to the shirt with small buttons.'],
  [/cuban|camp collar|resort collar/, 'cuban / camp collar: a flat, open collar lying on the chest, with no collar stand.'],
  [/polo/, 'polo collar: soft knit collar with a short buttoned placket.'],
  [/crew neck|round neck/, 'crew neck: round neckline with no collar.'],
  [/v[- ]neck/, 'v-neck: V-shaped neckline with no collar.'],
  [/henley/, 'henley: round collarless neckline with a short button placket.'],
  [/turtle ?neck|roll ?neck/, 'turtleneck: high folded neck, no collar.'],
  [/jean|denim/, 'JEANS: denim fabric with visible twill texture, five-pocket jeans construction, contrast stitching and rivets. Not chinos, not formal trousers.'],
  [/chino/, 'CHINOS: smooth cotton twill (NOT denim), slanted front pockets, casual flat front, no crease. Not jeans, not formal trousers.'],
  [/trouser|slacks|formal pant|dress pant/, 'TROUSERS: tailored formal trousers in smooth suiting fabric with a pressed front crease and clean waistband. Not jeans, not chinos.'],
  [/jogger|track ?pant|sweatpant/, 'JOGGERS: soft knit fabric with elastic waistband and cuffed ankles.'],
  [/cargo/, 'CARGO PANTS: with side cargo pockets on the thighs.'],
  [/shorts/, 'SHORTS: above the knee.'],
  [/short[- ]sleeve|half[- ]sleeve/, 'short sleeves (not full sleeves).'],
  [/kurta/, 'KURTA: long tunic reaching mid-thigh or knee, not a regular shirt.'],
]

function mustKeep(item) {
  const text = [item.subcategory, item.description].filter(Boolean).join(' ').toLowerCase()
  const rules = DETAIL_RULES.filter(([re]) => re.test(text)).map(([, rule]) => rule)
  if (!rules.length && item.category === 'top') rules.push('copy the collar / neckline exactly as shown in its image.')
  if (!rules.length && item.category === 'bottom') rules.push('copy the exact trouser type, fabric and fit shown in its image.')
  return rules.length ? ` MUST KEEP: ${rules.join(' ')}` : ''
}

/** "navy (#2c3550 sampled from the photo)" style colour line for one garment. */
function colourLine(item, hex) {
  const names = (item.colors || []).filter((c) => c && String(c).trim()).join(' / ')
  const sampled = hex ? `${hex} sampled from the photo` : ''
  const what = names && sampled ? `${names} (${sampled})` : names || (sampled ? `${hex} (sampled from the photo)` : 'exactly as in its photo')
  return ` Exact colour: ${what} — do not lighten, darken, saturate or shift hue.`
}

const BODY_FIDELITY =
  "RULE 1 — BODY FIDELITY (the most important rule): fit the garments to the person's ACTUAL body exactly as it is in image 1 — " +
  'the same belly / stomach projection, chest, waist, hips, shoulders, weight and overall silhouette. Never slim, flatten, tone, ' +
  'tighten or idealise the body: the stomach must not look flatter, the waist not narrower and the body not leaner than in image 1. ' +
  'The garment images are flat-lay / hanger product references for DESIGN AND COLOUR ONLY — never borrow their shape, their drape ' +
  'or the body of any model wearing them. The new top drapes over the real stomach with the same forward projection as in image 1, ' +
  'so the belly stays clearly visible in the silhouette (front and side outline), with fabric falling from the chest over the stomach.'

const COLOUR_FIDELITY =
  "RULE 2 — COLOUR FIDELITY: reproduce each garment's exact colour and shade from its own photo, using the colour names and sampled " +
  'hex codes above. Do not lighten, darken, saturate, desaturate or shift the hue, and do not let the lighting of image 1 recolour ' +
  'the garments beyond natural shading and folds.'

/**
 * Image-edit prompt. opts.bodyNote (owner's own words, verbatim) goes first as the top-priority rule;
 * opts.colorHints = { itemId: '#rrggbb' } sampled on the client from the garment photos.
 */
function buildPrompt(items, opts = {}) {
  const hints = opts.colorHints || {}
  const bodyNote = typeof opts.bodyNote === 'string' ? opts.bodyNote.trim() : ''
  const lines = items.map(
    (it, i) => `Image ${i + 2}: ${describe(it)}.${colourLine(it, hints[String(it.id || '').toLowerCase()])}${mustKeep(it)}`
  )
  const cats = Array.from(new Set(items.map((it) => it.category).filter(Boolean)))
  return [
    bodyNote
      ? `TOP-PRIORITY RULE from the person in image 1 (overrides everything below), in their own words: "${bodyNote}"`
      : null,
    BODY_FIDELITY,
    `Edit image 1: replace only the person's clothing with the garments shown in the other images (${cats.join(', ') || 'garments'} as given); keep everything else identical.`,
    'Image 1 is the base photo to edit. Keep the same person exactly: face, facial features, expression, hair, skin tone, body shape and proportions.',
    'Keep the original pose, background, lighting, framing, crop and camera angle unchanged.',
    'Keep eyewear exactly as in image 1 — if the person wears glasses/specs keep the same frames; if sunglasses keep sunglasses; if none, add none. Do not add, remove or change glasses, watches, jewellery or headwear unless they are one of the listed garments.',
    'Dress the person in exactly these garments, faithfully matching their colour, pattern, fabric, cut and details, fitted to the real body from image 1 with realistic drape, folds and shadows:',
    ...lines,
    COLOUR_FIDELITY,
    'Wear every top UNTUCKED: the shirt / t-shirt / kurta hem hangs loose and naturally over the waistband of the bottoms — never tucked in, not half-tucked. Tops sit with a relaxed, true-to-body fit through the stomach and waist (not tight or clinging, and never hiding or flattening the stomach), draping naturally over the midsection.',
    "Reproduce each garment's construction exactly from its image and the MUST KEEP notes: collar or neckline type, sleeve length, closures, pockets, and whether the bottom is jeans, chinos or trousers. Never substitute a standard shirt collar or generic pants.",
    'Any clothing category not listed above stays exactly as it is in image 1. Do not add, remove or restyle anything else. Photorealistic result, no text or watermarks.',
  ]
    .filter(Boolean)
    .join('\n')
}

const INSTRUCTIONS =
  'You are a virtual try-on photo editor. Call the image_generation tool exactly once. ' +
  "Pass the user's text to the image_generation tool VERBATIM as the prompt; do not summarise, shorten or rephrase it, and do not add or drop anything. " +
  'When input images are given, edit the FIRST image (the person) and use the others only as garment references. Do not reply with text.'

const VERIFY_INSTRUCTIONS =
  'You are a strict quality reviewer for virtual try-on images. You compare a GENERATED image with the ORIGINAL photo of the ' +
  'person and with the product photo of each garment, and report only real, visible problems. Answer with the JSON schema only.'

function verifyPrompt(pending) {
  const rule = pending.bodyNote ? `\nThe person's own top-priority rule: "${pending.bodyNote}" — fail if it is not respected.` : ''
  return [
    'Check the GENERATED try-on image (last image) against the ORIGINAL photo (first image) and the garment photos in between.',
    'Set pass=false if ANY of these is clearly wrong:',
    '1. Body / belly fidelity: body shape, weight, belly / stomach projection, chest, waist and silhouette must match the ORIGINAL. Fail if the stomach looks flatter, the waist narrower or the body slimmer / more toned than in the original.',
    '2. Face / identity: same person, face, hair, skin tone and expression.',
    '3. Garment colours: each garment colour and shade must match its photo (and the sampled hex if given). Fail on visibly lighter, darker, more / less saturated or hue-shifted colours.',
    '4. Construction: collar / neckline type, sleeve length and details of tops; bottom type (jeans vs chinos vs trousers vs shorts) and fit.',
    '5. Tops are worn untucked (hem hanging over the waistband).',
    '6. Eyewear is the same as in the original (same glasses / sunglasses / none).' + rule,
    'Ignore small differences in folds, lighting, background details or image sharpness.',
    `issues: at most ${MAX_ISSUES} short, specific corrections for an image editor, each formatted "<area>: <fix>" where area is 1–3 words, e.g. "belly shape: restore the stomach projection from the original photo — do not flatten it" or "shirt colour: make the shirt the exact navy of its photo (#2c3550), it is too light". Empty array when pass is true.`,
  ].join('\n')
}

const VERIFY_SCHEMA = {
  type: 'object',
  properties: {
    pass: { type: 'boolean' },
    issues: { type: 'array', items: { type: 'string' } },
  },
  required: ['pass', 'issues'],
  additionalProperties: false,
}

const SAFETY_MSG = "OpenAI's safety system blocked this try-on. Try a different photo of yourself or different garments."

function mapOpenAIError(status, err, model) {
  const e = (err && err.error) || {}
  const code = String(e.code || e.type || '')
  const msg = typeof e.message === 'string' ? e.message.slice(0, 200) : ''
  if (/moderation|safety|content_policy/i.test(code) || /safety system|moderation|content policy/i.test(msg)) {
    return { status: 422, code: 'moderation_blocked', message: SAFETY_MSG }
  }
  if (status === 429) {
    if (code === 'insufficient_quota' || /quota|billing/i.test(msg)) {
      return { status: 503, code: 'insufficient_quota', message: 'Your OpenAI account is out of credits (insufficient quota). Add billing on platform.openai.com, then try again.' }
    }
    return { status: 503, code: 'rate_limited', message: 'OpenAI rate limit reached. Wait a minute and try again.' }
  }
  if (status === 401) return { status: 502, code: 'auth', message: 'OpenAI rejected the API key. Check OPENAI_API_KEY in Netlify.' }
  if (status === 403) {
    return /verif/i.test(msg)
      ? { status: 502, code: 'org_verification', message: `OpenAI requires organization verification for image generation (${model}). Verify your org on platform.openai.com.` }
      : { status: 502, code: 'forbidden', message: `OpenAI denied access to ${model}.${msg ? ` ${msg}` : ''}` }
  }
  if (status === 404 || code === 'model_not_found') {
    return { status: 502, code: 'model_not_found', message: `Model "${model}" isn't available on this OpenAI account. Set OPENAI_TRYON_MODEL / OPENAI_IMAGE_MODEL.` }
  }
  if (status === 400) {
    return { status: 422, code: code || 'bad_request', message: `OpenAI couldn't process this request${msg ? `: ${msg}` : '.'}` }
  }
  if (status >= 500) return { status: 503, code: 'openai_unavailable', message: 'OpenAI is having trouble right now. Please try again shortly.' }
  return { status: 502, code: code || `http_${status}`, message: `Image generation failed (OpenAI ${status}).` }
}

class TryOnError extends HttpError {
  constructor(status, code, message) {
    super(status, message)
    this.code = code
  }
}

async function openai(method, path, body) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), OPENAI_TIMEOUT_MS)
  try {
    return await fetch(`${OPENAI_RESPONSES_URL}${path}`, {
      method,
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
  } catch (e) {
    throw new TryOnError(502, 'network', 'Could not reach OpenAI. Please try again.')
  } finally {
    clearTimeout(timer)
  }
}

async function readErr(res) {
  try {
    return await res.json()
  } catch (e) {
    return null
  }
}

/** Best-effort: remove the stored response (and its input photos) from OpenAI. */
async function deleteResponse(id) {
  try {
    const res = await openai('DELETE', `/${encodeURIComponent(id)}`)
    if (!res.ok && res.status !== 404) console.error(`[wardrobe] openai delete response -> ${res.status}`)
  } catch (e) {
    console.error('[wardrobe] openai delete response failed')
  }
}

function requireOpenAIKey() {
  if (!process.env.OPENAI_API_KEY) {
    throw new HttpError(500, 'Server not configured: OPENAI_API_KEY is not set (needed for try-on).')
  }
}

/** { itemId: '#rrggbb' } → only valid hex values for requested ids (lower-cased). */
function parseColorHints(raw, ids) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    const id = String(k).trim().toLowerCase()
    if (ids.includes(id) && typeof v === 'string' && HEX_RE.test(v.trim())) out[id] = v.trim().toLowerCase()
  }
  return out
}

function validateStartBody(body) {
  if (body.mode === 'test') return { mode: 'test', ids: [], key: `test-${Date.now()}`, photo: 1, colorHints: {}, preview: false }
  const preview = body.preview === true
  const photo = parsePhoto(body.photo)
  const raw = Array.isArray(body.itemIds) ? body.itemIds : null
  if (!raw || raw.length === 0) throw new HttpError(400, 'Pick at least one item to try on.')
  const ids = normaliseIds(raw)
  if (ids.length > MAX_ITEMS) throw new HttpError(400, `Too many items (max ${MAX_ITEMS}).`)
  if (!ids.every((id) => UUID_RE.test(id))) throw new HttpError(400, 'itemIds must be item UUIDs.')
  const key = tryOnKey(ids, photo, preview) // a "-pv" key is only valid with preview: true (and vice versa)
  if (typeof body.key !== 'string' || body.key.toLowerCase() !== key) throw new HttpError(400, 'Invalid try-on key.')
  return { mode: 'tryon', ids, key, photo, colorHints: parseColorHints(body.colorHints, ids), preview }
}

async function loadItems({ supabaseUrl, anonKey, token }, ids) {
  let res
  try {
    res = await fetch(
      `${supabaseUrl}/rest/v1/wardrobe_items?select=id,image_path,category,subcategory,colors,pattern,description&id=in.(${ids.join(',')})`,
      { headers: { apikey: anonKey, Authorization: `Bearer ${token}` } }
    )
  } catch (e) {
    throw new HttpError(502, 'Could not reach the database.')
  }
  if (!res.ok) {
    console.error(`[wardrobe] rest GET wardrobe_items -> ${res.status}`)
    throw new HttpError(502, 'Could not load your closet items.')
  }
  const rows = await res.json()
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.image_path)
    .sort((a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category))
}

const dataUrl = (buf, type = 'image/jpeg') => `data:${type};base64,${buf.toString('base64')}`
const paths = (uid, key) => {
  const dir = `${uid}/tryons`
  return {
    dir,
    png: `${dir}/${key}.png`,
    err: `${dir}/${key}.error.json`,
    pending: `${dir}/${key}.pending.json`,
    candidate: `${dir}/${key}.candidate.png`,
    meta: `${dir}/${key}.meta.json`,
  }
}
const stamp = (o) => Date.parse((o && (o.updated_at || o.created_at)) || '') || 0

async function saveError(store, p, code, message) {
  try {
    await store.upload(p.err, JSON.stringify({ error: message, code, at: new Date().toISOString() }), 'application/json')
  } catch (e) {
    // ignore; the response still carries the message
  }
}

/** The owner's "how my body should look in try-ons" note ({ownerId}/me/body.json), or ''. Never throws. */
async function loadBodyNote(store, uid) {
  try {
    const buf = await store.download(`${uid}/me/body.json`)
    if (!buf) return ''
    const data = JSON.parse(buf.toString('utf8'))
    return data && typeof data.text === 'string' ? data.text.trim().slice(0, MAX_BODY_NOTE) : ''
  } catch (e) {
    return ''
  }
}

/** POST /v1/responses → response id. Maps errors (and saves them to the look's error file when `p` given). */
async function createResponse(request, label, store, p) {
  const res = await openai('POST', '', request)
  if (!res.ok) {
    const mapped = mapOpenAIError(res.status, await readErr(res), label)
    console.error(`[wardrobe] openai create response -> ${res.status} (${mapped.code})`)
    if (store && p) await saveError(store, p, mapped.code, mapped.message)
    throw new TryOnError(mapped.status, mapped.code, mapped.message)
  }
  const created = await res.json()
  if (!created || !created.id) throw new TryOnError(502, 'empty', 'OpenAI did not accept the request. Please try again.')
  return created.id
}

async function cancelAndDelete(id) {
  try {
    await openai('POST', `/${encodeURIComponent(id)}/cancel`)
  } catch (e) {
    // ignore
  }
  await deleteResponse(id)
}

/** Writes pending.json; on failure cancels + deletes the just-created OpenAI response and rethrows. */
async function savePending(store, p, pending) {
  try {
    await store.upload(p.pending, JSON.stringify(pending), 'application/json')
  } catch (e) {
    await cancelAndDelete(pending.responseId)
    throw e
  }
}

function imageRequest(prompt, images, tool) {
  const model = tryonModel()
  const request = {
    model,
    background: true,
    store: true, // required to poll a background response after ~10 min; deleted after use
    instructions: INSTRUCTIONS,
    input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }, ...images] }],
    tools: [tool],
    tool_choice: { type: 'image_generation' },
  }
  const reasoning = tryonReasoning(model)
  if (reasoning) request.reasoning = reasoning
  return request
}

/**
 * POST body { itemIds, outfitName?, key, photo?: 1|2, preview?: true, colorHints?: { itemId: '#rrggbb' } } or { mode: 'test' }
 * → { status: 'pending', key, responseId, stage }
 */
async function start(session, body) {
  requireOpenAIKey()
  const { mode, ids, key, photo: slot, colorHints, preview } = validateStartBody(body)
  const uid = session.ownerId || session.user.id // shared wardrobe: owner's folder
  const store = storageClient(session)
  const p = paths(uid, key)

  if (mode === 'tryon') {
    const existing = await store.list(p.dir, key)
    const pending = existing.find((o) => o.name === `${key}.pending.json`)
    if (pending && Date.now() - stamp(pending) < PENDING_FRESH_MS) {
      return { status: 'pending', key, photo: slot, alreadyRunning: true }
    }
  }

  const model = imageModel()
  const tool = { type: 'image_generation', model, output_format: 'png' }
  let prompt
  let images = []
  const record = { mode, photo: slot, stage: 'generating', ...(preview ? { preview: true } : {}) }

  if (mode === 'test') {
    Object.assign(tool, { quality: 'low', size: '1024x1024', action: 'generate' })
    prompt = TEST_PROMPT
  } else {
    const photoPath = `${uid}/me/${PHOTO_FILES[slot]}`
    const [photo, items, bodyNote] = await Promise.all([store.download(photoPath), loadItems(session, ids), loadBodyNote(store, uid)])
    if (!photo) {
      throw new TryOnError(400, 'no_photo', slot === 2 ? 'Add your photo (Photo 2) in the Me tab first.' : 'Add your photo in the Me tab first.')
    }
    const owned = items.filter((it) => it.image_path.startsWith(`${uid}/`))
    if (owned.length === 0) throw new TryOnError(400, 'no_items', 'None of these items are in your closet any more.')
    const bufs = await Promise.all(owned.map((it) => store.download(it.image_path)))
    const usable = owned.filter((it, i) => bufs[i])
    if (usable.length === 0) throw new TryOnError(400, 'no_items', "Couldn't load the photos of these items.")

    Object.assign(tool, {
      quality: preview ? previewQuality() : (process.env.OPENAI_IMAGE_QUALITY || '').trim() || defaultQuality(),
      size: sizeFor(imageSize(photo)),
      action: 'edit',
    })
    // Older GPT Image models default to low input fidelity; gpt-image-2+ rejects the parameter.
    if (/^gpt-image-1/.test(model)) tool.input_fidelity = 'high'
    prompt = buildPrompt(usable, { bodyNote, colorHints })
    images = [
      { type: 'input_image', image_url: dataUrl(photo), detail: 'high' }, // image 1 = the person (base to edit)
      ...bufs.filter(Boolean).map((b) => ({ type: 'input_image', image_url: dataUrl(b), detail: 'high' })),
    ]
    Object.assign(record, {
      prompt,
      tool,
      bodyNote,
      photoPath,
      garments: usable.map((it) => ({
        path: it.image_path,
        label: describe(it).slice(0, 200),
        hex: colorHints[String(it.id).toLowerCase()] || null,
      })),
      retried: false,
      issues: [],
    })
  }

  await store.remove([p.err, p.candidate])
  const responseId = await createResponse(imageRequest(prompt, images, tool), `${tryonModel()} / ${model}`, store, p)
  await savePending(store, p, { responseId, startedAt: new Date().toISOString(), ...record })
  return { status: 'pending', key, photo: slot, responseId, stage: 'generating', ...(preview ? { preview: true } : {}) }
}

function failureMessage(resp) {
  const err = (resp && resp.error) || {}
  const code = String(err.code || '')
  const msg = typeof err.message === 'string' ? err.message.slice(0, 200) : ''
  if (/moderation|safety|content_policy/i.test(code) || /safety|moderation|content policy/i.test(msg)) {
    return { code: 'moderation_blocked', message: SAFETY_MSG }
  }
  if (/rate_limit/i.test(code)) return { code, message: 'OpenAI rate limit reached. Wait a minute and try again.' }
  if (resp && resp.status === 'incomplete') {
    const reason = resp.incomplete_details && resp.incomplete_details.reason
    if (reason === 'content_filter') return { code: 'moderation_blocked', message: SAFETY_MSG }
    return { code: 'incomplete', message: `Image generation stopped early${reason ? ` (${reason})` : ''}. Please try again.` }
  }
  if (resp && resp.status === 'cancelled') return { code: 'cancelled', message: 'Image generation was cancelled.' }
  return { code: code || 'failed', message: `Image generation failed${msg ? `: ${msg}` : '.'}` }
}

function imageCall(resp) {
  return (resp.output || []).find((o) => o && o.type === 'image_generation_call' && typeof o.result === 'string' && o.result) || null
}

function outputText(resp) {
  return (resp.output || [])
    .filter((o) => o && o.type === 'message')
    .flatMap((o) => o.content || [])
    .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
    .join(' ')
    .trim()
    .slice(0, 200)
}

function cleanIssues(list) {
  return (Array.isArray(list) ? list : [])
    .filter((x) => typeof x === 'string' && x.trim())
    .map((x) => x.trim().slice(0, 240))
    .slice(0, MAX_ISSUES)
}

async function readPending(store, p) {
  try {
    const buf = await store.download(p.pending)
    return buf ? JSON.parse(buf.toString('utf8')) : null
  } catch (e) {
    return null
  }
}

/** Saves the final PNG (+ meta), removes the working files. → { status: 'done', verified? } */
async function finalize(ctx, image, meta) {
  const { store, p } = ctx
  await store.upload(p.png, image, 'image/png')
  if (meta) {
    try {
      await store.upload(p.meta, JSON.stringify({ ...meta, at: new Date().toISOString() }), 'application/json')
    } catch (e) {
      // the look itself is saved; meta is informational
    }
  }
  await store.remove(meta ? [p.pending, p.err, p.candidate] : [p.pending, p.err, p.candidate, p.meta])
  return meta ? { status: 'done', verified: meta.verified } : { status: 'done' }
}

/** Accepts the stored candidate (first image) as the final look. */
async function acceptCandidate(ctx, meta) {
  const image = await ctx.store.download(ctx.p.candidate)
  if (!image) {
    const message = 'The generated look was lost. Please try again.'
    await saveError(ctx.store, ctx.p, 'lost', message)
    await ctx.store.remove([ctx.p.pending])
    return { status: 'error', error: message }
  }
  return finalize(ctx, image, meta)
}

/** Signed URLs (1h, fetchable by OpenAI) for the owner photo, garment photos and optionally the candidate. */
async function signInputs(ctx, withCandidate) {
  const { pending, store, p } = ctx
  const garments = Array.isArray(pending.garments) ? pending.garments : []
  const list = [pending.photoPath, ...garments.map((g) => g.path), ...(withCandidate ? [p.candidate] : [])]
  const urls = await store.signUrls(list, 3600)
  if (!list.every((x) => typeof x === 'string' && urls[x])) throw new TryOnError(502, 'sign_failed', 'Could not prepare the photos.')
  return { urls, garments }
}

async function startVerify(ctx) {
  const { pending, p } = ctx
  const { urls, garments } = await signInputs(ctx, true)
  const img = (url) => ({ type: 'input_image', image_url: url, detail: 'high' })
  const content = [
    { type: 'input_text', text: verifyPrompt(pending) },
    { type: 'input_text', text: 'ORIGINAL photo of the person:' },
    img(urls[pending.photoPath]),
    ...garments.flatMap((g, i) => [
      { type: 'input_text', text: `Garment ${i + 1}: ${g.label}${g.hex ? ` · sampled colour ${g.hex}` : ''}` },
      img(urls[g.path]),
    ]),
    { type: 'input_text', text: 'GENERATED try-on image to check:' },
    img(urls[p.candidate]),
  ]
  const model = tryonModel()
  const request = {
    model,
    background: true,
    store: true,
    instructions: VERIFY_INSTRUCTIONS,
    input: [{ role: 'user', content }],
    text: { format: { type: 'json_schema', name: 'tryon_review', schema: VERIFY_SCHEMA, strict: true } },
  }
  const reasoning = tryonReasoning(model)
  if (reasoning) request.reasoning = reasoning
  return createResponse(request, model)
}

async function startRegeneration(ctx, issues) {
  const { pending } = ctx
  const { urls, garments } = await signInputs(ctx, false)
  const prompt = `${pending.prompt}\nCorrections from review of a previous attempt (fix ALL of these, keep every rule above): ${issues.join('; ')}`
  const images = [pending.photoPath, ...garments.map((g) => g.path)].map((x) => ({ type: 'input_image', image_url: urls[x], detail: 'high' }))
  return createResponse(imageRequest(prompt, images, pending.tool), `${tryonModel()} / ${(pending.tool && pending.tool.model) || imageModel()}`)
}

/** The generation (first or retry) finished with an image. */
async function onImage(ctx, image) {
  const { store, p, pending, responseId } = ctx
  const stage = pending.stage || 'generating'
  const canVerify = pending.mode !== 'test' && !pending.preview && stage === 'generating' && verifyEnabled() && pending.prompt && pending.tool && pending.photoPath
  if (!canVerify) {
    const meta = stage === 'regenerating' ? { verified: 'retried', issues: cleanIssues(pending.issues) } : null
    const out = await finalize(ctx, image, meta)
    await deleteResponse(responseId)
    return out
  }
  // Netlify kills a call after 10s, so this poll only stores the image; the next poll starts the review.
  // The generation response is kept until pending.json points at the review, so a killed call can't strand the look.
  await store.upload(p.candidate, image, 'image/png')
  await store.upload(p.pending, JSON.stringify({ ...pending, candidateReady: true }), 'application/json')
  return { status: 'pending', stage: 'verifying' }
}

/** Second half of onImage (no OpenAI GET): start the review, then drop the generation response. */
async function startVerifyStep(ctx) {
  const { store, p, pending, responseId } = ctx
  let verifyId = null
  try {
    verifyId = await startVerify(ctx)
  } catch (e) {
    console.error(`[wardrobe] tryon verify start failed (${(e && e.code) || 'error'})`)
  }
  if (!verifyId) {
    const out = await acceptCandidate(ctx, { verified: 'unverified', issues: [] })
    await deleteResponse(responseId)
    return out
  }
  const next = { ...pending, stage: 'verifying', responseId: verifyId }
  delete next.candidateReady
  await savePending(store, p, next)
  await deleteResponse(responseId)
  return { status: 'pending', stage: 'verifying' }
}

/** The review finished: accept, or start the single retry with the reviewer's corrections. */
async function onVerified(ctx, resp) {
  const { store, p, pending, responseId } = ctx
  const acceptThenDelete = async (meta) => {
    const out = await acceptCandidate(ctx, meta)
    await deleteResponse(responseId)
    return out
  }
  const parsed = resp.status === 'completed' ? parseJson(outputOf(resp).text) : null
  if (!parsed || typeof parsed.pass !== 'boolean') {
    console.error(`[wardrobe] tryon verify unreadable (${resp.status})`)
    return acceptThenDelete({ verified: 'unverified', issues: [] })
  }
  const issues = cleanIssues(parsed.issues)
  if (parsed.pass) return acceptThenDelete({ verified: 'pass', issues: [] })
  if (pending.retried || !issues.length) return acceptThenDelete({ verified: 'failed', issues })

  let regenId = null
  try {
    regenId = await startRegeneration(ctx, issues)
  } catch (e) {
    console.error(`[wardrobe] tryon regenerate start failed (${(e && e.code) || 'error'})`)
  }
  if (!regenId) return acceptThenDelete({ verified: 'failed', issues })
  await savePending(store, p, { ...pending, stage: 'regenerating', responseId: regenId, retried: true, issues })
  await deleteResponse(responseId)
  return { status: 'pending', stage: 'regenerating', issues }
}

/** POST body { key } → { status: 'pending' | 'done' | 'error' | 'none', stage?, issues?, verified?, error? } */
async function status(session, body) {
  requireOpenAIKey()
  const key = typeof body.key === 'string' ? body.key.trim().toLowerCase() : ''
  if (!KEY_RE.test(key)) throw new HttpError(400, 'Invalid try-on key.')
  const uid = session.ownerId || session.user.id // shared wardrobe: owner's folder
  const store = storageClient(session)
  const p = paths(uid, key)

  const listing = await store.list(p.dir, key)
  const has = (suffix) => listing.find((o) => o.name === `${key}${suffix}`)
  const png = has('.png')
  const pendingObj = has('.pending.json')

  const errorResult = async () => {
    const buf = await store.download(p.err)
    let message = 'Generating the look failed.'
    try {
      message = JSON.parse(buf.toString('utf8')).error || message
    } catch (e) {
      // keep default
    }
    return { status: 'error', error: message }
  }

  if (!pendingObj) {
    if (png) return { status: 'done' }
    if (has('.error.json')) return errorResult()
    return { status: 'none' }
  }

  const pending = await readPending(store, p)
  const responseId = pending && typeof pending.responseId === 'string' ? pending.responseId : ''
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(responseId)) {
    await store.remove([p.pending])
    return png ? { status: 'done' } : { status: 'none' }
  }
  const stage = pending.stage || 'generating'
  const pendingOut = () => ({ status: 'pending', stage, ...(stage === 'regenerating' ? { issues: cleanIssues(pending.issues) } : {}) })

  const ctx = { store, p, pending, responseId }
  if (stage === 'generating' && pending.candidateReady) return startVerifyStep(ctx)

  const res = await openai('GET', `/${encodeURIComponent(responseId)}`)
  if (res.status === 404) {
    // Another poll already moved on (next stage / finished and deleted it), or it expired.
    const latest = await readPending(store, p)
    if (latest && latest.responseId && latest.responseId !== responseId) {
      return { status: 'pending', stage: latest.stage || 'generating' }
    }
    const again = await store.list(p.dir, key)
    if (again.find((o) => o.name === `${key}.png`)) {
      await store.remove([p.pending])
      return { status: 'done' }
    }
    // An image was already made (an earlier call was cut off mid-step): keep it rather than fail.
    if (again.find((o) => o.name === `${key}.candidate.png`)) {
      console.error(`[wardrobe] tryon response missing at stage ${stage}; using the stored image`)
      return acceptCandidate(ctx, { verified: 'unverified', issues: cleanIssues(pending.issues) })
    }
    await store.remove([p.pending])
    if (again.find((o) => o.name === `${key}.error.json`)) return errorResult()
    const message = 'This generation expired. Please try again.'
    await saveError(store, p, 'expired', message)
    return { status: 'error', error: message }
  }
  if (!res.ok) {
    const mapped = mapOpenAIError(res.status, await readErr(res), 'responses')
    console.error(`[wardrobe] openai get response -> ${res.status} (${mapped.code})`)
    if (res.status === 429 || res.status >= 500) return pendingOut() // transient; keep polling
    throw new TryOnError(mapped.status, mapped.code, mapped.message)
  }
  const resp = await res.json()

  if (resp.status === 'queued' || resp.status === 'in_progress') return pendingOut()

  if (stage === 'verifying') return onVerified(ctx, resp)

  const call = resp.status === 'completed' ? imageCall(resp) : null
  if (call) {
    if (typeof call.revised_prompt === 'string') {
      // Length only (never content): a much shorter revised prompt means the mainline model rewrote ours.
      console.log(`[wardrobe] tryon revised_prompt length ${call.revised_prompt.length} (sent ${(pending.prompt || '').length})`)
    }
    return onImage(ctx, Buffer.from(call.result, 'base64'))
  }

  let failure
  if (resp.status === 'completed') {
    const text = outputText(resp)
    failure = /safety|policy|can't|cannot|unable/i.test(text)
      ? { code: 'moderation_blocked', message: SAFETY_MSG }
      : { code: 'no_image', message: `OpenAI didn't return an image${text ? `: “${text}”` : ''}. Please try again.` }
  } else {
    failure = failureMessage(resp)
  }
  console.error(`[wardrobe] tryon response ${resp.status} (${failure.code})`)
  // The retry failed: keep the first (reviewed) image rather than nothing.
  if (stage === 'regenerating') {
    const out = await acceptCandidate(ctx, { verified: 'failed', issues: cleanIssues(pending.issues) })
    await deleteResponse(responseId)
    return out
  }
  await deleteResponse(responseId)
  await saveError(store, p, failure.code, failure.message)
  await store.remove([p.pending, p.candidate])
  return { status: 'error', error: failure.message }
}

module.exports = {
  start,
  status,
  tryOnKey,
  imageSize,
  sizeFor,
  buildPrompt,
  mapOpenAIError,
  parseColorHints,
  tryonModel,
  imageModel,
  defaultQuality,
  previewQuality,
  INSTRUCTIONS,
  DEFAULT_IMAGE_MODEL,
  PHOTO_FILES,
}
