// "My own plan" trips (kind: 'manual'): the owner picks every outfit, day by day; the AI only suggests changes
// (job type 'improve', netlify/functions/_lib/improve.js) that the owner accepts or ignores.
// Pure helpers — no Supabase / network imports (safe to unit test in node). Stored with trips.js saveTrip.
//
// Manual trip JSON (same file as other trips: {ownerId}/trips/{id}.json):
// { id, kind: 'manual', name, dayCount, startDate: null, packIds: [itemId],
//   days: [{ index: 1..dayCount, note: '', outfits: [{ id, label, itemIds: [itemId] }] }],
//   locked: false, packed: { [itemId]: true },
//   suggestions?: [{ ...suggestion, scope: 'outfit'|'plan', forOutfitId: id|null }],   pending AI suggestions
//   suggestionNotes?: { plan?: string, [outfitId]: string },
//   createdAt, updatedAt }
// Trips without `kind` are the AI-planned kind ('planned').

export const MAX_MANUAL_DAYS = 30
export const MAX_DAY_OUTFITS = 8
export const MAX_OUTFIT_ITEMS = 10
export const MAX_LABEL = 40
export const MAX_NOTE = 200
export const MAX_REQUEST = 300
export const MAX_PACK = 200
export const MAX_SUGGESTIONS = 40
export const PREVIEW_MAX_ITEMS = 6 // the try-on server accepts at most 6 pieces
export const LABEL_CHIPS = ['Morning', 'Day', 'Evening', 'Night', 'Beach', 'Travel']
export const IMPROVE_JOB_TIMEOUT_MS = 8 * 60 * 1000
const CATEGORIES = ['top', 'bottom', 'shoes', 'outerwear', 'accessory']
const OUTFIT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

const lc = (id) => String(id || '').toLowerCase()
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

function randomId(prefix) {
  let s = ''
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const b = new Uint8Array(6)
    crypto.getRandomValues(b)
    s = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  } else {
    s = Math.random().toString(16).slice(2, 14).padEnd(12, '0')
  }
  return `${prefix}${s}`
}

export const newOutfitId = () => randomId('o-')

export function isManual(trip) {
  return !!trip && trip.kind === 'manual'
}

/** Count of outfits across the plan. */
export function outfitCount(trip) {
  return ((trip && trip.days) || []).reduce((n, d) => n + ((d.outfits || []).length), 0)
}

/** "5 days · My own plan" */
export function manualSummary(trip) {
  return `${plural((trip && trip.dayCount) || ((trip && trip.days) || []).length, 'day')} · My own plan`
}

function emptyDay(index) {
  return { index, note: '', outfits: [] }
}

/** A new (unsaved) manual trip. `id` is assigned by saveTrip when missing. */
export function newManualTrip({ name, dayCount, packIds } = {}) {
  const n = clampDays(dayCount)
  return {
    kind: 'manual',
    name: String(name || '').trim().slice(0, 80) || 'My trip',
    dayCount: n,
    startDate: null,
    packIds: Array.isArray(packIds) ? packIds.slice(0, MAX_PACK) : [],
    days: Array.from({ length: n }, (_, i) => emptyDay(i + 1)),
    locked: false,
    packed: {},
    createdAt: null,
    updatedAt: null,
  }
}

export function clampDays(n) {
  const v = Math.round(Number(n))
  if (!Number.isFinite(v)) return 1
  return Math.min(MAX_MANUAL_DAYS, Math.max(1, v))
}

/** Null when the manual trip can be saved, else the reason. */
export function validateManualTrip(trip) {
  if (!trip || typeof trip !== 'object') return 'Nothing to save.'
  if (!String(trip.name || '').trim()) return 'Give the trip a name.'
  const n = trip.dayCount
  if (!Number.isInteger(n) || n < 1 || n > MAX_MANUAL_DAYS) return `A trip can have 1 to ${MAX_MANUAL_DAYS} days.`
  if (!Array.isArray(trip.days) || trip.days.length !== n) return 'The days of this trip are out of step. Please reload.'
  if (trip.packIds !== undefined && (!Array.isArray(trip.packIds) || trip.packIds.length > MAX_PACK)) return `You can pack at most ${MAX_PACK} pieces.`
  const ids = new Set()
  for (let i = 0; i < n; i += 1) {
    const d = trip.days[i]
    if (!d || d.index !== i + 1) return 'The days of this trip are out of step. Please reload.'
    if (typeof (d.note || '') !== 'string' || (d.note || '').length > MAX_NOTE) return `Day ${i + 1}: the note can be at most ${MAX_NOTE} characters.`
    if (!Array.isArray(d.outfits)) return `Day ${i + 1} is damaged.`
    if (d.outfits.length > MAX_DAY_OUTFITS) return `Day ${i + 1}: at most ${MAX_DAY_OUTFITS} outfits per day.`
    for (const o of d.outfits) {
      if (!o || typeof o.id !== 'string' || !OUTFIT_ID_RE.test(o.id) || ids.has(o.id)) return `Day ${i + 1} has a damaged outfit.`
      ids.add(o.id)
      if (typeof (o.label || '') !== 'string' || (o.label || '').length > MAX_LABEL) return `Outfit names can be at most ${MAX_LABEL} characters.`
      if (!Array.isArray(o.itemIds) || o.itemIds.length > MAX_OUTFIT_ITEMS) return `An outfit can have at most ${MAX_OUTFIT_ITEMS} pieces.`
    }
  }
  if (trip.suggestions !== undefined && trip.suggestions !== null && (!Array.isArray(trip.suggestions) || trip.suggestions.length > MAX_SUGGESTIONS)) {
    return 'Too many AI suggestions are waiting. Accept or ignore some first.'
  }
  return null
}

// ---------------------------------------------------------------- days

/** Outfits that would be removed by changing the day count to n. */
export function outfitsLostBy(trip, n) {
  const keep = clampDays(n)
  return ((trip && trip.days) || []).filter((d) => d.index > keep).reduce((sum, d) => sum + (d.outfits || []).length, 0)
}

/** Trip with `n` days: new empty days at the end, or the last days removed (with their outfits + suggestions). */
export function setDayCount(trip, n) {
  const count = clampDays(n)
  const days = []
  for (let i = 1; i <= count; i += 1) days.push((trip.days || [])[i - 1] ? { ...trip.days[i - 1], index: i } : emptyDay(i))
  const alive = new Set(days.flatMap((d) => (d.outfits || []).map((o) => o.id)))
  const suggestions = (trip.suggestions || []).filter((s) => suggestionApplies({ ...trip, days, dayCount: count }, s) && (!s.forOutfitId || alive.has(s.forOutfitId)))
  return { ...trip, dayCount: count, days, suggestions }
}

export function setDayNote(trip, index, note) {
  return mapDay(trip, index, (d) => ({ ...d, note: String(note || '').slice(0, MAX_NOTE) }))
}

function mapDay(trip, index, fn) {
  return { ...trip, days: (trip.days || []).map((d) => (d.index === index ? fn(d) : d)) }
}

// ---------------------------------------------------------------- outfits

/** { day, outfit } or null. */
export function findOutfit(trip, outfitId) {
  for (const day of (trip && trip.days) || []) {
    const outfit = (day.outfits || []).find((o) => o.id === outfitId)
    if (outfit) return { day, outfit }
  }
  return null
}

/** "Outfit N" — the first number not used on that day. */
export function defaultOutfitLabel(day) {
  const used = new Set(((day && day.outfits) || []).map((o) => o.label))
  let n = ((day && day.outfits) || []).length + 1
  while (used.has(`Outfit ${n}`)) n += 1
  return `Outfit ${n}`
}

/** Clean an outfit draft: label trimmed (≤ 40, default from the day), unique ids, ≤ 10 pieces. */
export function cleanOutfit(o, day) {
  const itemIds = []
  ;((o && o.itemIds) || []).forEach((id) => {
    if (id && !itemIds.some((x) => lc(x) === lc(id))) itemIds.push(id)
  })
  return {
    id: (o && o.id) || newOutfitId(),
    label: String((o && o.label) || '').trim().slice(0, MAX_LABEL) || defaultOutfitLabel(day),
    itemIds: itemIds.slice(0, MAX_OUTFIT_ITEMS),
  }
}

/** Adds (or replaces, same id) an outfit on day `index`; its pieces join packIds. Throws when the day is full. */
export function upsertOutfit(trip, index, outfit) {
  const day = (trip.days || []).find((d) => d.index === index)
  if (!day) throw new Error('That day is not part of this trip.')
  const exists = (day.outfits || []).some((o) => o.id === outfit.id)
  if (!exists && (day.outfits || []).length >= MAX_DAY_OUTFITS) throw new Error(`A day can have at most ${MAX_DAY_OUTFITS} outfits.`)
  const clean = cleanOutfit(outfit, exists ? { outfits: [] } : day)
  const next = mapDay(trip, index, (d) => ({
    ...d,
    outfits: exists ? d.outfits.map((o) => (o.id === clean.id ? clean : o)) : (d.outfits || []).concat(clean),
  }))
  return { ...next, packIds: addToPack(trip.packIds, clean.itemIds) }
}

export function removeOutfit(trip, outfitId) {
  return {
    ...trip,
    days: (trip.days || []).map((d) => ({ ...d, outfits: (d.outfits || []).filter((o) => o.id !== outfitId) })),
    suggestions: (trip.suggestions || []).filter((s) => s.outfitId !== outfitId && s.forOutfitId !== outfitId),
  }
}

/** Copy of an outfit right after it, same day ("Evening (copy)"). Throws when the day is full. */
export function duplicateOutfit(trip, outfitId) {
  const found = findOutfit(trip, outfitId)
  if (!found) return trip
  const { day, outfit } = found
  if (day.outfits.length >= MAX_DAY_OUTFITS) throw new Error(`A day can have at most ${MAX_DAY_OUTFITS} outfits.`)
  const copy = { id: newOutfitId(), label: `${outfit.label || 'Outfit'} (copy)`.slice(0, MAX_LABEL), itemIds: outfit.itemIds.slice() }
  return mapDay(trip, day.index, (d) => {
    const i = d.outfits.findIndex((o) => o.id === outfitId)
    return { ...d, outfits: d.outfits.slice(0, i + 1).concat(copy, d.outfits.slice(i + 1)) }
  })
}

/** Draft item toggle: removes when present, adds when < 10. → { itemIds, full } */
export function toggleItem(itemIds, id) {
  const list = itemIds || []
  if (list.some((x) => lc(x) === lc(id))) return { itemIds: list.filter((x) => lc(x) !== lc(id)), full: false }
  if (list.length >= MAX_OUTFIT_ITEMS) return { itemIds: list, full: true }
  return { itemIds: list.concat(id), full: false }
}

/** packIds plus `extra` (no duplicates, ≤ 200). */
export function addToPack(packIds, extra) {
  const base = Array.isArray(packIds) ? packIds.slice() : []
  const have = new Set(base.map(lc))
  ;(extra || []).forEach((id) => {
    if (id && !have.has(lc(id)) && base.length < MAX_PACK) {
      have.add(lc(id))
      base.push(id)
    }
  })
  return base
}

// ---------------------------------------------------------------- AI suggestions ('improve' job)

/**
 * Params for the 'improve' job. scope 'outfit' needs outfitId. Item ids of deleted closet items are left out
 * when `items` is given (closet rows); ids are lowercased.
 */
export function buildImproveParams(trip, { scope, outfitId, request, items } = {}) {
  const known = items ? new Set(items.map((it) => lc(it.id))) : null
  const ok = (id) => !known || known.has(lc(id))
  const params = {
    scope,
    dayCount: trip.dayCount,
    days: (trip.days || []).map((d) => ({
      index: d.index,
      note: String(d.note || '').slice(0, MAX_NOTE),
      outfits: (d.outfits || []).map((o) => ({ id: o.id, label: String(o.label || '').slice(0, MAX_LABEL), itemIds: o.itemIds.filter(ok).map(lc).slice(0, MAX_OUTFIT_ITEMS) })),
    })),
    packIds: Array.from(new Set((trip.packIds || []).filter(ok).map(lc))).slice(0, MAX_PACK),
  }
  if (scope === 'outfit') params.targetOutfitId = outfitId
  const r = String(request || '').trim().slice(0, MAX_REQUEST)
  if (r) params.request = r
  return params
}

/** True while a suggestion can still be applied to the current plan (its outfit exists / its day has room). */
export function suggestionApplies(trip, s) {
  if (!s) return false
  if (s.kind === 'new') {
    const day = ((trip && trip.days) || []).find((d) => d.index === (s.newOutfit && s.newOutfit.dayIndex))
    return !!day && day.outfits.length < MAX_DAY_OUTFITS
  }
  const found = findOutfit(trip, s.outfitId)
  if (!found) return false
  const have = new Set(found.outfit.itemIds.map(lc))
  const after = found.outfit.itemIds.filter((id) => !(s.remove || []).some((r) => lc(r) === lc(id))).length + (s.add || []).filter((id) => !have.has(lc(id))).length
  return after > 0 && after <= MAX_OUTFIT_ITEMS
}

/**
 * Applies one accepted suggestion: edit → remove/add pieces on that outfit; new → a new outfit on that day.
 * New pieces join packIds. The suggestion is removed from trip.suggestions. Throws when it no longer applies.
 */
export function applySuggestion(trip, s) {
  if (!suggestionApplies(trip, s)) throw new Error('This suggestion no longer fits your plan.')
  let next
  if (s.kind === 'new') {
    const day = trip.days.find((d) => d.index === s.newOutfit.dayIndex)
    next = upsertOutfit(trip, day.index, { id: newOutfitId(), label: s.newOutfit.label || defaultOutfitLabel(day), itemIds: s.newOutfit.itemIds })
  } else {
    const { day, outfit } = findOutfit(trip, s.outfitId)
    const removed = outfit.itemIds.filter((id) => !(s.remove || []).some((r) => lc(r) === lc(id)))
    const itemIds = removed.concat((s.add || []).filter((id) => !removed.some((x) => lc(x) === lc(id))))
    next = upsertOutfit(trip, day.index, { ...outfit, itemIds })
  }
  return dropSuggestion(next, s.id)
}

export function dropSuggestion(trip, suggestionId) {
  return { ...trip, suggestions: (trip.suggestions || []).filter((x) => x.id !== suggestionId) }
}

/**
 * Stores an 'improve' result on the trip: replaces earlier suggestions of the same request (the plan, or that one
 * outfit) and keeps the stylist's note. Suggestion ids are made unique on the trip.
 */
export function addSuggestions(trip, result) {
  const scope = result && result.scope === 'outfit' ? 'outfit' : 'plan'
  const forOutfitId = scope === 'outfit' ? result.targetOutfitId || null : null
  const key = forOutfitId || 'plan'
  const stamp = Date.now().toString(36)
  const kept = (trip.suggestions || []).filter((s) => (s.forOutfitId || 'plan') !== key)
  const fresh = ((result && result.suggestions) || []).map((s, i) => ({ ...s, id: `${key}-${stamp}-${i}`, scope, forOutfitId }))
  const notes = { ...(trip.suggestionNotes || {}) }
  if (result && result.note) notes[key] = String(result.note).slice(0, 300)
  else delete notes[key]
  return { ...trip, suggestions: kept.concat(fresh).slice(-MAX_SUGGESTIONS), suggestionNotes: notes }
}

/** Pending suggestions for one outfit's panel (forOutfitId) or the plan panel ('plan'). */
export function suggestionsFor(trip, key) {
  return ((trip && trip.suggestions) || []).filter((s) => (s.forOutfitId || 'plan') === key)
}

export function clearSuggestionNote(trip, key) {
  const notes = { ...(trip.suggestionNotes || {}) }
  delete notes[key]
  return { ...trip, suggestionNotes: notes }
}

// ---------------------------------------------------------------- packing list

/**
 * Packing list for a manual trip: every piece used in an outfit, grouped by category (CATEGORIES order, then
 * 'other' for deleted items), with where it's worn.
 * → { groups: [{ category, entries: [{ id, item, uses: [{ dayIndex, outfitId, label }], days, packed }] }],
 *     total, packedCount, unused: [{ id, item }] (picked but in no outfit) }
 */
export function manualPackingList(trip, items = []) {
  const byId = {}
  ;(items || []).forEach((it) => {
    if (it && it.id) byId[lc(it.id)] = it
  })
  const uses = {}
  ;((trip && trip.days) || []).forEach((d) => {
    ;(d.outfits || []).forEach((o) => {
      ;(o.itemIds || []).forEach((raw) => {
        const id = lc(raw)
        if (!uses[id]) uses[id] = []
        if (!uses[id].some((u) => u.outfitId === o.id)) uses[id].push({ dayIndex: d.index, outfitId: o.id, label: o.label || 'Outfit' })
      })
    })
  })
  const packed = (trip && trip.packed) || {}
  const groups = {}
  Object.keys(uses).forEach((id) => {
    const item = byId[id] || null
    const category = item && CATEGORIES.includes(item.category) ? item.category : 'other'
    if (!groups[category]) groups[category] = []
    groups[category].push({ id, item, uses: uses[id], days: new Set(uses[id].map((u) => u.dayIndex)).size, packed: !!packed[id] })
  })
  const out = CATEGORIES.concat('other')
    .filter((c) => groups[c])
    .map((category) => ({ category, entries: groups[category].sort((a, b) => b.uses.length - a.uses.length || a.uses[0].dayIndex - b.uses[0].dayIndex) }))
  const unused = []
  ;((trip && trip.packIds) || []).forEach((raw) => {
    const id = lc(raw)
    const item = byId[id]
    if (item && !uses[id] && !unused.some((u) => u.id === id)) unused.push({ id, item })
  })
  const rank = (u) => (CATEGORIES.includes(u.item.category) ? CATEGORIES.indexOf(u.item.category) : CATEGORIES.length)
  unused.sort((a, b) => rank(a) - rank(b))
  return {
    groups: out,
    total: out.reduce((n, g) => n + g.entries.length, 0),
    packedCount: out.reduce((n, g) => n + g.entries.filter((e) => e.packed).length, 0),
    unused,
  }
}

/** "Day 1 · Morning, Day 3 · Evening" */
export function usesText(uses) {
  return (uses || []).map((u) => `Day ${u.dayIndex} · ${u.label}`).join(', ')
}
