// Job type "improve": AI SUGGESTIONS for a trip the owner planned themselves ("My own plan" trips). The owner picks
// every outfit; the AI only proposes changes they can accept or ignore (nothing is applied server-side).
// Vision: same closet labels + signed photo URLs as _lib/suggest.js / _lib/trip.js.
//
// params {
//   scope: 'outfit' | 'plan',
//   dayCount: 1..30,
//   days: [{ index: 1..dayCount (unique), note?: string (<= 200),
//            outfits: [{ id: /^[A-Za-z0-9_-]{1,64}$/ (unique across the plan), label?: string (<= 40),
//                        itemIds: [uuid] (<= 10) }] (<= 8 per day) }]          (<= dayCount days)
//   targetOutfitId?: string        scope 'outfit': the outfit to improve (required, must be in days)
//   packIds?: [uuid] (<= 200)      the clothes the owner is packing
//   request?: string (<= 300)      "what I'm thinking" (optional, top priority)
// }
// The model sees ONLY the packed items plus any items used in the plan's outfits (tagged closet items; deleted /
// untagged ids are ignored), with photos, the owner's profile + notes + body note, and FIT_RULE (never tuck).
//
// Result (wardrobe-ai-status → result):
//   { scope, targetOutfitId, generatedAt, note,
//     suggestions: [
//       { id, kind: 'edit', outfitId, title (<= 60), reason (<= 200), add: [uuid], remove: [uuid] }
//       { id, kind: 'new', newOutfit: { dayIndex, label (<= 40), itemIds: [uuid] }, title, reason }   (plan only)
//     ] }   max 3 for an outfit, max 8 for a plan.
// Validation: every id is in the allowed set; remove ids are in that outfit; add ids already in it are dropped;
// the resulting outfit is non-empty and <= 10 items; no-op / duplicate suggestions are dropped; a suggestion with
// any unknown id is dropped whole. Outfit scope: edits of the target outfit only. New outfits: a real day with room
// (< 8 outfits, counting earlier new-outfit suggestions), 1..10 allowed items.
const { HttpError } = require('./http')
const { storageClient } = require('./storage')
const { restClient } = require('./rest')
const { imageDetail, FIT_RULE, UUID_RE, SIGN_TTL, shuffle, label } = require('./suggest')

const MAX_DAYS = 30
const MAX_OUTFITS_PER_DAY = 8
const MAX_OUTFIT_ITEMS = 10
const MAX_LABEL = 40
const MAX_NOTE = 200
const MAX_REQUEST = 300
const MAX_PACK = 200
const MAX_TITLE = 60
const MAX_REASON = 200
const MAX_BODY_NOTE = 1000
const LIMIT = { outfit: 3, plan: 8 }
const OUTFIT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const bad = (msg) => new HttpError(400, msg)

function text(v, max, what) {
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string') throw bad(`${what} must be text.`)
  const t = v.trim()
  if (t.length > max) throw bad(`${what} must be at most ${max} characters.`)
  return t
}

function idList(v, max, what) {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > max || !v.every((id) => typeof id === 'string' && UUID_RE.test(id.trim()))) {
    throw bad(`${what} must be a list of up to ${max} closet item ids.`)
  }
  return [...new Set(v.map((id) => id.trim().toLowerCase()))]
}

// ---------------------------------------------------------------- params

function parseParams(p) {
  const scope = p.scope
  if (scope !== 'outfit' && scope !== 'plan') throw bad("scope must be 'outfit' or 'plan'.")
  const dayCount = p.dayCount
  if (!Number.isInteger(dayCount) || dayCount < 1 || dayCount > MAX_DAYS) throw bad(`dayCount must be a whole number from 1 to ${MAX_DAYS}.`)
  if (!Array.isArray(p.days) || p.days.length > dayCount) throw bad('days must be a list with at most dayCount days.')
  const seenDays = new Set()
  const seenOutfits = new Set()
  const days = p.days.map((d, i) => {
    if (!isObj(d)) throw bad(`days[${i}] must be an object.`)
    if (!Number.isInteger(d.index) || d.index < 1 || d.index > dayCount) throw bad(`days[${i}].index must be from 1 to ${dayCount}.`)
    if (seenDays.has(d.index)) throw bad('Each day index can appear only once.')
    seenDays.add(d.index)
    const outfits = d.outfits === undefined || d.outfits === null ? [] : d.outfits
    if (!Array.isArray(outfits) || outfits.length > MAX_OUTFITS_PER_DAY) throw bad(`A day can have at most ${MAX_OUTFITS_PER_DAY} outfits.`)
    return {
      index: d.index,
      note: text(d.note, MAX_NOTE, `days[${i}].note`),
      outfits: outfits.map((o, j) => {
        if (!isObj(o)) throw bad(`days[${i}].outfits[${j}] must be an object.`)
        if (typeof o.id !== 'string' || !OUTFIT_ID_RE.test(o.id)) throw bad(`days[${i}].outfits[${j}].id is invalid.`)
        if (seenOutfits.has(o.id)) throw bad('Each outfit id can appear only once.')
        seenOutfits.add(o.id)
        return {
          id: o.id,
          label: text(o.label, MAX_LABEL, `days[${i}].outfits[${j}].label`),
          itemIds: idList(o.itemIds, MAX_OUTFIT_ITEMS, `days[${i}].outfits[${j}].itemIds`),
        }
      }),
    }
  })
  days.sort((a, b) => a.index - b.index)
  let targetOutfitId = null
  if (scope === 'outfit') {
    if (typeof p.targetOutfitId !== 'string' || !seenOutfits.has(p.targetOutfitId)) throw bad('targetOutfitId must be one of the outfits in days.')
    targetOutfitId = p.targetOutfitId
  }
  const packIds = idList(p.packIds, MAX_PACK, 'packIds')
  const request = text(p.request, MAX_REQUEST, 'request')
  return { scope, dayCount, days, targetOutfitId, packIds, request }
}

// ---------------------------------------------------------------- validation (pure)

function clean(s, max) {
  return typeof s === 'string' ? s.trim().replace(/\s+/g, ' ').slice(0, max) : ''
}

/**
 * Model suggestions → validated suggestions with real ids.
 * ctx: { scope, targetOutfitId, items: [[sid, id, category]], outfits: [[osid, outfitId, dayIndex, [itemIds]]],
 *        dayCount, dayOutfitCounts: { [dayIndex]: n } }
 */
function validateSuggestions(ctx, parsed) {
  const toReal = new Map((ctx.items || []).map(([sid, id]) => [sid, id]))
  const allowed = new Set((ctx.items || []).map(([, id]) => id))
  const outfitByShort = new Map((ctx.outfits || []).map(([osid, id, dayIndex, itemIds]) => [osid, { id, dayIndex, itemIds }]))
  const outfitById = new Map((ctx.outfits || []).map(([, id, dayIndex, itemIds]) => [id, { id, dayIndex, itemIds }]))
  const limit = LIMIT[ctx.scope] || 3
  const counts = { ...(ctx.dayOutfitCounts || {}) }
  // Map short (or real) ids → real allowed ids; null when any id is unknown.
  const mapIds = (xs) => {
    if (!Array.isArray(xs)) return xs === undefined || xs === null ? [] : null
    const out = []
    for (const x of xs) {
      const s = String(x).trim()
      const real = toReal.get(s) || (allowed.has(s.toLowerCase()) ? s.toLowerCase() : null)
      if (!real) return null
      if (!out.includes(real)) out.push(real)
    }
    return out
  }
  const seen = new Set()
  const out = []
  for (const s of parsed && Array.isArray(parsed.suggestions) ? parsed.suggestions : []) {
    if (out.length >= limit) break
    if (!isObj(s)) continue
    const title = clean(s.title, MAX_TITLE) || 'Suggestion'
    const reason = clean(s.reason, MAX_REASON)
    const n = s.newOutfit
    if (isObj(n)) {
      if (ctx.scope !== 'plan') continue
      const dayIndex = Number(n.day !== undefined ? n.day : n.dayIndex)
      if (!Number.isInteger(dayIndex) || dayIndex < 1 || dayIndex > ctx.dayCount) continue
      if ((counts[dayIndex] || 0) >= MAX_OUTFITS_PER_DAY) continue
      const itemIds = mapIds(n.item_ids !== undefined ? n.item_ids : n.itemIds)
      if (!itemIds || !itemIds.length || itemIds.length > MAX_OUTFIT_ITEMS) continue
      const key = `new|${dayIndex}|${[...itemIds].sort().join(',')}`
      if (seen.has(key)) continue
      seen.add(key)
      counts[dayIndex] = (counts[dayIndex] || 0) + 1
      out.push({ id: `s${out.length + 1}`, kind: 'new', newOutfit: { dayIndex, label: clean(n.label, MAX_LABEL) || 'Outfit', itemIds }, title, reason })
      continue
    }
    const ref = typeof s.outfit === 'string' ? s.outfit.trim() : typeof s.outfitId === 'string' ? s.outfitId.trim() : ''
    const target = outfitByShort.get(ref) || outfitById.get(ref)
    if (!target) continue
    if (ctx.scope === 'outfit' && target.id !== ctx.targetOutfitId) continue
    const add0 = mapIds(s.add)
    const remove = mapIds(s.remove)
    if (!add0 || !remove) continue
    if (remove.some((id) => !target.itemIds.includes(id))) continue
    if (add0.some((id) => remove.includes(id))) continue
    const add = add0.filter((id) => !target.itemIds.includes(id))
    if (!add.length && !remove.length) continue // no-op
    const result = target.itemIds.filter((id) => !remove.includes(id)).concat(add)
    if (!result.length || result.length > MAX_OUTFIT_ITEMS) continue
    const key = `edit|${target.id}|${[...add].sort().join(',')}|${[...remove].sort().join(',')}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ id: `s${out.length + 1}`, kind: 'edit', outfitId: target.id, title, reason, add, remove })
  }
  return out
}

// ---------------------------------------------------------------- prompt

const INSTRUCTIONS = `You are a talented personal stylist reviewing a trip wardrobe plan the user made THEMSELVES from their own clothes. You can SEE a photo of every item; each photo is preceded by its id and tags. Trust the photo over the tags when they disagree (true colour, fabric, texture, warmth, collar, fit, hem length).
Your job is to SUGGEST improvements the user may accept or ignore — never rewrite their plan. Respect their choices and their notes ("what I'm thinking"); improve, don't replace. Repeating pieces across days is fine and intended.
Hard rules:
- Use only item ids from the clothes list (i1, i2, …) and outfit ids from the plan (o1, o2, …).
- "remove" may only contain items that are in that outfit; "add" only items not already in it. An outfit stays non-empty and has at most ${MAX_OUTFIT_ITEMS} items.
- A good outfit normally has one top, one bottom (or a one-piece), shoes, and optionally one jacket/outerwear and up to two accessories — point out missing basics (e.g. no shoes) or clashes.
${FIT_RULE}
What makes a useful suggestion: a clear colour/texture/formality fix, a better piece for the occasion described in the notes or label, a missing piece, a swap to balance repeats, a jacket for an evening. Each suggestion is small and specific (usually 1-2 pieces swapped/added/removed).
Output: JSON matching the schema. title: 2-6 words ("Swap to the white sneakers"). reason: max 25 words, specific (colour, fit, occasion). If the plan is already good, return fewer suggestions (even none) and say so in "note". "note": one short sentence for the user, or "".`

function suggestionSchema(scope, itemShort, outfitShort, dayCount) {
  const ids = { type: 'array', items: { type: 'string', enum: itemShort.length ? itemShort : [''] } }
  const props = {
    outfit: { type: 'string', enum: outfitShort.length ? outfitShort.concat(scope === 'plan' ? [''] : []) : [''] },
    title: { type: 'string' },
    reason: { type: 'string' },
    add: ids,
    remove: ids,
  }
  const required = ['outfit', 'title', 'reason', 'add', 'remove']
  if (scope === 'plan') {
    props.newOutfit = {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['day', 'label', 'item_ids'],
          properties: { day: { type: 'integer', minimum: 1, maximum: dayCount }, label: { type: 'string' }, item_ids: ids },
        },
        { type: 'null' },
      ],
    }
    required.push('newOutfit')
  }
  return {
    type: 'object',
    additionalProperties: false,
    required: ['suggestions', 'note'],
    properties: {
      suggestions: { type: 'array', items: { type: 'object', additionalProperties: false, required, properties: props } },
      note: { type: 'string' },
    },
  }
}

async function loadBodyNote(store, ownerId) {
  try {
    const buf = await store.download(`${ownerId}/me/body.json`)
    if (!buf) return ''
    const data = JSON.parse(buf.toString('utf8'))
    return data && typeof data.text === 'string' ? data.text.trim().slice(0, MAX_BODY_NOTE) : ''
  } catch (e) {
    return ''
  }
}

// ---------------------------------------------------------------- prepare / finish

async function prepare(session, rawParams) {
  const params = parseParams(rawParams)
  const ownerId = session.ownerId || session.user.id
  const rest = restClient(session)
  const store = storageClient(session)
  const [allItems, profiles, bodyNote] = await Promise.all([
    rest.get('wardrobe_items?select=id,image_path,category,subcategory,colors,pattern,formality,seasons,description&category=not.is.null'),
    rest.get('wardrobe_profile?select=profile_text,notes&limit=1'),
    loadBodyNote(store, ownerId),
  ])
  // Allowed = packed items + items used in the plan's outfits (only tagged closet items; others are ignored).
  const want = new Set(params.packIds)
  for (const d of params.days) for (const o of d.outfits) o.itemIds.forEach((id) => want.add(id))
  const lower = (i) => String(i.id).toLowerCase()
  const items = allItems.filter((i) => want.has(lower(i)))
  if (!items.length) throw new HttpError(422, 'Pick the clothes you’re packing (or add some to an outfit) first.')
  const known = new Set(items.map(lower))
  // Outfit item ids → only known items (deleted / untagged ones are ignored).
  for (const d of params.days) for (const o of d.outfits) o.itemIds = o.itemIds.filter((id) => known.has(id))
  if (params.scope === 'outfit') {
    const t = params.days.flatMap((d) => d.outfits).find((o) => o.id === params.targetOutfitId)
    if (t && !t.itemIds.length && !params.packIds.length) throw new HttpError(422, 'Add some clothes to this outfit first.')
  }

  const short = {}
  const triples = items.map((it, idx) => {
    short[lower(it)] = `i${idx + 1}`
    return [`i${idx + 1}`, lower(it), it.category]
  })
  const outfits = []
  const dayOutfitCounts = {}
  for (const d of params.days) {
    dayOutfitCounts[d.index] = d.outfits.length
    for (const o of d.outfits) outfits.push([`o${outfits.length + 1}`, o.id, d.index, o.itemIds])
  }
  const oShort = new Map(outfits.map(([osid, id]) => [id, osid]))
  const ctx = { scope: params.scope, targetOutfitId: params.targetOutfitId, items: triples, outfits, dayCount: params.dayCount, dayOutfitCounts }

  const byIndex = new Map(params.days.map((d) => [d.index, d]))
  const planLines = []
  for (let i = 1; i <= params.dayCount; i += 1) {
    const d = byIndex.get(i)
    planLines.push(`Day ${i}${d && d.note ? ` — what I'm thinking: "${d.note}"` : ''}`)
    if (!d || !d.outfits.length) {
      planLines.push('  (no outfits yet)')
      continue
    }
    for (const o of d.outfits) {
      const pieces = o.itemIds.map((id) => short[id]).filter(Boolean)
      const mark = params.scope === 'outfit' && o.id === params.targetOutfitId ? '  ← IMPROVE THIS ONE' : ''
      planLines.push(`  ${oShort.get(o.id)} "${o.label || 'Outfit'}": ${pieces.length ? pieces.join(', ') : '(empty)'}${mark}`)
    }
  }
  const profile = profiles[0] || {}
  const task =
    params.scope === 'outfit'
      ? `Suggest up to ${LIMIT.outfit} improvements for outfit ${oShort.get(params.targetOutfitId)} only (each one edits that outfit with "add"/"remove"; "outfit" is always ${oShort.get(params.targetOutfitId)}). Consider the day's note and the rest of the plan.`
      : `Review my whole plan and suggest up to ${LIMIT.plan} improvements. Each suggestion EITHER edits one outfit ("outfit" = its id, with "add"/"remove", and "newOutfit": null) OR adds a new outfit to a day ("outfit": "", empty "add"/"remove", "newOutfit": { day, label, item_ids }) — e.g. an evening look on a day that needs one. A day can have at most ${MAX_OUTFITS_PER_DAY} outfits.`
  const intro = [
    `I'm going on a ${params.dayCount}-day trip and planned my outfits myself.`,
    params.request ? `What I'm thinking (top priority): "${params.request}"` : '',
    task,
    `My plan (outfit id "label": item ids):\n${planLines.join('\n')}`,
    profile.profile_text ? `About me: ${profile.profile_text}` : '',
    profile.notes ? `My notes: ${profile.notes}` : '',
    bodyNote ? `About my body: ${bodyNote}` : '',
    `Clothes I'm packing / using (${items.length} items; each label is followed by its photo). Suggest only these:`,
  ]
    .filter(Boolean)
    .join('\n\n')

  const own = items.filter((i) => i.image_path && String(i.image_path).startsWith(`${ownerId}/`))
  const urls = await store.signUrls(own.map((i) => i.image_path), SIGN_TTL)
  const detail = imageDetail(items.length)
  const content = [{ type: 'input_text', text: intro }]
  for (const it of shuffle(items)) {
    content.push({ type: 'input_text', text: label(it, short[lower(it)], urls[it.image_path] ? '' : '(no photo)') })
    if (urls[it.image_path]) content.push({ type: 'input_image', image_url: urls[it.image_path], detail })
  }
  content.push({ type: 'input_text', text: 'Now return your suggestions as JSON.' })

  return {
    params,
    ctx,
    request: {
      instructions: INSTRUCTIONS,
      input: [{ role: 'user', content }],
      text: {
        format: {
          type: 'json_schema',
          name: 'plan_suggestions',
          strict: true,
          schema: suggestionSchema(params.scope, triples.map((t) => t[0]), outfits.map((o) => o[0]), params.dayCount),
        },
      },
      max_output_tokens: 16000,
    },
  }
}

async function finish(session, job, parsed) {
  const ctx = job.ctx || {}
  return {
    scope: ctx.scope,
    targetOutfitId: ctx.targetOutfitId || null,
    generatedAt: new Date().toISOString(),
    suggestions: validateSuggestions(ctx, parsed),
    note: clean(parsed && parsed.note, 300),
  }
}

module.exports = { prepare, finish, parseParams, validateSuggestions, INSTRUCTIONS, LIMIT }
