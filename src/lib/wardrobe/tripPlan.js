// Pure helpers for the Trips UI: trip ↔ 'trip' AI job (netlify/functions/_lib/trip.js), outfit slot edits,
// top usage and date formatting. No Supabase / network imports (safe to unit test in node).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_FIXED_ITEMS = 8
const MAX_KEEP = 6
export const MAX_PACK = 200
export const TRIP_JOB_TIMEOUT_MS = 12 * 60 * 1000
export const SLOT_ORDER = ['top', 'bottom', 'outerwear', 'shoes', 'accessory']
export const SLOT_LABEL = { top: 'Top', bottom: 'Bottom', outerwear: 'Jacket', shoes: 'Shoes', accessory: 'Extras' }
export const SLOT_MAX = { top: 1, bottom: 1, outerwear: 1, shoes: 1, accessory: 2 }
export const SLOT_OPTIONAL = { outerwear: true, accessory: true }

const ids = (list) =>
  (list || [])
    .map((id) => String(id || '').trim().toLowerCase())
    .filter((id) => UUID_RE.test(id))
    .filter((id, i, a) => a.indexOf(id) === i)

const lc = (id) => String(id || '').toLowerCase()
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

function hasOutfit(o) {
  return !!(o && Array.isArray(o.itemIds) && o.itemIds.length)
}

/** The job's day shape: { date, city, activity, evening, weather }. */
export function jobDay(day) {
  const w = day.weather
  return {
    date: day.date,
    city: String(day.city || '').slice(0, 80),
    activity: String(day.activity || '').slice(0, 60),
    evening: !!day.evening,
    weather: w ? { min: w.min, max: w.max, rainPct: w.rainPct, rainMm: w.rainMm, code: w.code, source: w.source } : null,
  }
}

/** { itemIds, eveningItemIds } for a planned day (used as `fixed`), or null when it has no day outfit. */
export function fixedOf(day) {
  if (!hasOutfit(day.outfit)) return null
  const itemIds = ids(day.outfit.itemIds).slice(0, MAX_FIXED_ITEMS)
  if (!itemIds.length) return null
  const evening = day.eveningOutfit && hasOutfit(day.eveningOutfit) ? ids(day.eveningOutfit.itemIds).slice(0, MAX_FIXED_ITEMS) : []
  return { itemIds, eveningItemIds: evening.length ? evening : null }
}

/**
 * Params for runJob('trip', ...).
 * - No onlyDates (full plan): every day is planned except days edited by hand (sent as `fixed`). With picks
 *   (trip.packIds), an edited day stays fixed only when all its pieces are still picked; otherwise it's re-planned.
 * - onlyDates: only those days are planned; every OTHER day that has an outfit is `fixed` (so its top counts).
 * keep: { [date]: [itemId] } pieces that must stay in that day's outfit.
 * includeGuidance: defaults to true for a full plan, false with onlyDates (server default).
 */
export function buildTripJobParams(trip, { onlyDates, keep, includeGuidance } = {}) {
  const days = (trip.days || []).slice().sort((a, b) => (a.date < b.date ? -1 : 1))
  const only = onlyDates && onlyDates.length ? Array.from(new Set(onlyDates)).sort() : null
  const pack = hasPicks(trip) ? ids(trip.packIds).slice(0, MAX_PACK) : []
  const picked = new Set(pack)
  const allPicked = (f) => !pack.length || f.itemIds.concat(f.eveningItemIds || []).every((id) => picked.has(id))
  const fixed = {}
  days.forEach((d) => {
    if (only ? only.includes(d.date) : !d.edited) return
    const f = fixedOf(d)
    if (f && (only || allPicked(f))) fixed[d.date] = f
  })
  const params = { country: String(trip.country || '').slice(0, 80), days: days.map(jobDay) }
  if (only) params.onlyDates = only
  if (Object.keys(fixed).length) params.fixed = fixed
  if (keep) {
    const k = {}
    Object.keys(keep).forEach((date) => {
      if (fixed[date]) return
      const list = ids(keep[date]).slice(0, MAX_KEEP)
      if (list.length) k[date] = list
    })
    if (Object.keys(k).length) params.keep = k
  }
  if (typeof includeGuidance === 'boolean') params.includeGuidance = includeGuidance
  if (trip.noJacket) params.noJacket = true
  if (pack.length) params.packIds = pack
  return params
}

// ---------------------------------------------------------------- what I'm packing (trip.packIds)

/** True when the owner picked the clothes for this trip (non-empty trip.packIds). */
export function hasPicks(trip) {
  return !!(trip && Array.isArray(trip.packIds) && trip.packIds.length)
}

/**
 * Ids to preselect in the pack picker (as the closet spells them; deleted / untagged items left out):
 * trip.packIds, or — for trips planned before picking existed — the items used in its outfits.
 */
export function defaultPackIds(trip, items) {
  const inCloset = new Map((items || []).filter((it) => it && it.id && it.category).map((it) => [lc(it.id), it.id]))
  const src = hasPicks(trip)
    ? trip.packIds
    : ((trip && trip.days) || []).flatMap((d) => [d.outfit, d.eveningOutfit]).flatMap((o) => (o && o.itemIds) || [])
  const out = []
  src.forEach((raw) => {
    const id = inCloset.get(lc(raw))
    if (id && !out.includes(id)) out.push(id)
  })
  return out
}

/**
 * Picks summary: { counts: { top, bottom, outerwear, shoes, accessory }, total, problem, repeats, hint, repeatHint }.
 * Outerwear isn't counted when noJacket. problem: why the picks can't be used (needs >= 1 top and 1 bottom) or null.
 * hint: "5 tops for 7 days"; repeatHint: "2 tops will be worn twice (never on back-to-back days)" when tops < days.
 */
export function packSummary(packIds, items, { days = 0, noJacket = false } = {}) {
  const set = new Set((packIds || []).map(lc))
  const counts = { top: 0, bottom: 0, outerwear: 0, shoes: 0, accessory: 0 }
  ;(items || []).forEach((it) => {
    if (!it || !set.has(lc(it.id)) || counts[it.category] === undefined) return
    if (noJacket && it.category === 'outerwear') return
    counts[it.category] += 1
  })
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  const problem =
    !counts.top && !counts.bottom ? 'Pick at least one top and one bottom.' : !counts.top ? 'Pick at least one top.' : !counts.bottom ? 'Pick at least one bottom.' : null
  const repeats = days && counts.top ? Math.max(0, days - counts.top) : 0
  const hint = days ? `${plural(counts.top, 'top')} for ${plural(days, 'day')}` : ''
  let repeatHint = ''
  if (repeats) {
    if (counts.top === 1) repeatHint = 'Your one top will be worn every day.'
    else if (repeats <= counts.top) repeatHint = `${repeats} top${repeats === 1 ? '' : 's'} will be worn twice (never on back-to-back days).`
    else repeatHint = `Each top will be worn about ${Math.ceil(days / counts.top)} times — pick more tops if you can.`
  }
  return { counts, total, problem, repeats, hint, repeatHint }
}

/** packIds plus `extra` ids (no duplicates). Trips without picks (whole closet) are returned unchanged. */
export function addPackIds(packIds, extra) {
  if (!Array.isArray(packIds) || !packIds.length) return packIds
  const have = new Set(packIds.map(lc))
  const add = []
  ;(extra || []).forEach((id) => {
    if (id && !have.has(lc(id))) {
      have.add(lc(id))
      add.push(id)
    }
  })
  return add.length ? packIds.concat(add) : packIds
}

/** Dates whose day or evening outfit uses a piece that isn't picked (none when the trip has no picks). */
export function daysOutsidePicks(trip) {
  if (!hasPicks(trip)) return []
  const set = new Set(trip.packIds.map(lc))
  return (trip.days || [])
    .filter((d) => [d.outfit, d.eveningOutfit].some((o) => ((o && o.itemIds) || []).some((id) => !set.has(lc(id)))))
    .map((d) => d.date)
}

/** Trip with every jacket (outerwear) removed from its day and evening outfits — for "Include jackets" off. */
export function stripJackets(trip, itemsById) {
  const strip = (o) => {
    if (!o || !Array.isArray(o.itemIds)) return o
    const itemIds = o.itemIds.filter((id) => {
      const it = itemsById[id] || itemsById[String(id).toLowerCase()]
      return !it || it.category !== 'outerwear'
    })
    return itemIds.length === o.itemIds.length ? o : { ...o, itemIds }
  }
  return { ...trip, days: (trip.days || []).map((d) => ({ ...d, outfit: strip(d.outfit), eveningOutfit: strip(d.eveningOutfit) })) }
}

/** Dates the AI would plan for these params (for progress text): onlyDates, or every non-fixed day. */
export function plannedDatesOf(params) {
  if (params.onlyDates) return params.onlyDates
  const fixed = params.fixed || {}
  return params.days.map((d) => d.date).filter((d) => !fixed[d])
}

function toOutfit(o) {
  if (!o || !Array.isArray(o.item_ids) || !o.item_ids.length) return null
  return { itemIds: o.item_ids.slice(), name: o.name || '', reason: o.reason || '' }
}

/**
 * One job result day → the trip day fields it sets:
 * { outfit, planError, planWarning } and, when the result has an `evening` key,
 * { eveningOutfit, eveningError, eveningWarning }.
 */
export function dayFieldsFromResult(r) {
  const outfit = toOutfit(r)
  const out = {
    outfit,
    planError: outfit ? null : r.message || "The AI couldn't plan this day.",
    planWarning: (outfit && r.warning) || null,
  }
  if (Object.prototype.hasOwnProperty.call(r, 'evening')) {
    const ev = toOutfit(r.evening)
    out.eveningOutfit = ev
    out.eveningError = ev ? null : r.eveningMessage || "The AI couldn't plan this evening."
    out.eveningWarning = (ev && r.eveningWarning) || null
  }
  return out
}

/**
 * Puts a job result on the trip (new object). Planned days get their outfits (edited: false); guidance is
 * replaced only when the result has one; plan info (note, generatedAt) kept in trip.planInfo.
 * Re-planned dates are removed from trip.pendingReplan.
 */
export function applyTripResult(trip, result) {
  const byDate = {}
  ;((result && result.days) || []).forEach((r) => {
    if (r && r.date) byDate[r.date] = r
  })
  const days = (trip.days || []).map((d) => {
    const r = byDate[d.date]
    if (!r) return d
    return { ...d, ...dayFieldsFromResult(r), edited: false }
  })
  const next = {
    ...trip,
    days,
    planInfo: {
      note: (result && result.note) || '',
      generatedAt: (result && result.generatedAt) || new Date().toISOString(),
    },
  }
  if (result && result.guidance) next.guidance = result.guidance
  if (Array.isArray(trip.pendingReplan)) {
    const left = trip.pendingReplan.filter((d) => !byDate[d])
    next.pendingReplan = left.length ? left : null
  }
  return next
}

/** Dates without a day outfit (never planned, or the AI failed). */
export function unplannedDates(trip) {
  return (trip.days || []).filter((d) => !hasOutfit(d.outfit)).map((d) => d.date)
}

/** Dates whose day outfit exists. */
export function plannedDates(trip) {
  return (trip.days || []).filter((d) => hasOutfit(d.outfit)).map((d) => d.date)
}

// ---------------------------------------------------------------- tops

/**
 * { [topId]: [dates] } of daytime + evening tops across the trip (ids lowercased).
 * excludeDate: leave that day out (the day being edited).
 */
export function topUsage(trip, itemsById, { excludeDate } = {}) {
  const out = {}
  ;(trip.days || []).forEach((d) => {
    if (d.date === excludeDate) return
    ;[d.outfit, d.eveningOutfit].forEach((o) => {
      ;((o && o.itemIds) || []).forEach((raw) => {
        const id = String(raw).toLowerCase()
        const it = itemsById[id] || itemsById[raw]
        if (!it || it.category !== 'top') return
        if (!out[id]) out[id] = []
        if (!out[id].includes(d.date)) out[id].push(d.date)
      })
    })
  })
  return out
}

/**
 * Daytime top repeats across the plan: { repeats, tops (picked, or in the closet), plannedDays, notEnough }.
 * repeats = Σ over tops (days worn − 1). notEnough = planned days > tops (picked tops when the trip has picks).
 */
export function topRepeatInfo(trip, items) {
  const byId = {}
  ;(items || []).forEach((it) => {
    byId[String(it.id).toLowerCase()] = it
  })
  const uses = {}
  let plannedDays = 0
  ;(trip.days || []).forEach((d) => {
    if (!hasOutfit(d.outfit)) return
    plannedDays += 1
    d.outfit.itemIds.forEach((raw) => {
      const id = String(raw).toLowerCase()
      if (byId[id] && byId[id].category === 'top') uses[id] = (uses[id] || 0) + 1
    })
  })
  const repeats = Object.values(uses).reduce((n, c) => n + Math.max(0, c - 1), 0)
  const picked = hasPicks(trip) ? new Set(trip.packIds.map(lc)) : null
  const tops = (items || []).filter((it) => it.category === 'top' && (!picked || picked.has(lc(it.id)))).length
  return { repeats, tops, plannedDays, notEnough: plannedDays > tops }
}

// ---------------------------------------------------------------- outfit slot edits

/** Closet items of an outfit grouped by slot: { top: [item], ... }. Unknown ids are skipped. */
export function outfitSlots(outfit, itemsById) {
  const out = {}
  SLOT_ORDER.forEach((s) => {
    out[s] = []
  })
  ;((outfit && outfit.itemIds) || []).forEach((id) => {
    const it = itemsById[id] || itemsById[String(id).toLowerCase()]
    if (it && out[it.category]) out[it.category].push(it)
  })
  return out
}

/**
 * Replaces one slot of an outfit with `newIds` (empty = none). Unknown (deleted) ids are dropped.
 * Keeps the outfit's name (or "Your pick"); the AI's reason no longer fits, so it's cleared.
 */
export function setSlot(outfit, category, newIds, itemsById) {
  const keep = ((outfit && outfit.itemIds) || []).filter((id) => {
    const it = itemsById[id]
    return it && it.category !== category
  })
  const add = (newIds || []).filter((id) => itemsById[id]).slice(0, SLOT_MAX[category] || 1)
  const all = keep.concat(add)
  const sorted = SLOT_ORDER.flatMap((s) => all.filter((id) => itemsById[id].category === s))
  return { itemIds: sorted, name: (outfit && outfit.name) || 'Your pick', reason: '' }
}

/** Null when an outfit can be saved, else what's missing ("Pick a top and a bottom."). */
export function outfitProblem(outfit, itemsById) {
  const s = outfitSlots(outfit, itemsById)
  if (!s.top.length && !s.bottom.length) return 'Pick a top and a bottom.'
  if (!s.top.length) return 'Pick a top.'
  if (!s.bottom.length) return 'Pick a bottom.'
  return null
}

// ---------------------------------------------------------------- formatting

function utc(date) {
  return new Date(`${date}T00:00:00Z`)
}

/** "Mon 3 Apr" */
export function fmtDay(date) {
  if (!date) return ''
  return utc(date).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
}

/** "3 Apr" */
export function fmtShort(date) {
  if (!date) return ''
  return utc(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}

/** "3–7 Apr 2027", "28 Mar – 2 Apr 2027", "30 Dec 2026 – 2 Jan 2027". */
export function fmtRange(from, to) {
  if (!from) return ''
  if (!to || to === from) return utc(from).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  const [fy, fm] = from.split('-')
  const [ty, tm] = to.split('-')
  const d = (x) => String(Number(x.split('-')[2]))
  const mon = (x) => utc(x).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' })
  if (fy === ty && fm === tm) return `${d(from)}–${d(to)} ${mon(to)} ${ty}`
  if (fy === ty) return `${d(from)} ${mon(from)} – ${d(to)} ${mon(to)} ${ty}`
  return `${d(from)} ${mon(from)} ${fy} – ${d(to)} ${mon(to)} ${ty}`
}

/** Month names covered by the trip: "April", "March–April". */
export function fmtMonths(from, to) {
  if (!from) return ''
  const m = (x) => utc(x).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' })
  const a = m(from)
  const b = m(to || from)
  return a === b ? a : `${a}–${b}`
}

/** "8–19°C" across the days with weather, or ''. */
export function tempRange(days) {
  const ws = (days || []).map((d) => d.weather).filter((w) => w && typeof w.min === 'number' && typeof w.max === 'number')
  if (!ws.length) return ''
  const lo = Math.round(Math.min(...ws.map((w) => w.min)))
  const hi = Math.round(Math.max(...ws.map((w) => w.max)))
  return `${lo}–${hi}°C`
}
