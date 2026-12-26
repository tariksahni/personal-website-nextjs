// Trips (vacation planning), client side. Each trip is one private JSON file in the "wardrobe" bucket:
//   {uid}/trips/{tripId}.json      ({uid} = getOwnerId(), so a linked member account shares the owner's trips)
//
// Trip JSON:
// { id, name, country, countryCode,
//   legs: [{ city, admin1, lat, lon, from, to }],                       // contiguous, sorted, ≤ 8
//   days: [{ date, city, activity, evening, weather, outfit, eveningOutfit, edited }], // one per date, ≤ 30
//     weather: { date, min, max, rainPct, rainMm, code, source: 'forecast'|'typical' } | null (see weather.js)
//     outfit / eveningOutfit: { itemIds, name, reason } | null
//   guidance: { summary, pack: [], avoid: [] } | null,
//   packIds?: [itemId]          the clothes the owner picked for this trip (the AI plans only from these; absent on
//                               older trips = whole closet), noJacket?: boolean,
//   packed: { [itemId]: true }, createdAt, updatedAt, weatherFetchedAt }
//
// kind: absent = this AI-planned kind ('planned'); 'manual' = "My own plan" (no legs/weather/country — see
// manualTrip.js for its shape). saveTrip validates each kind with its own rules.
//
// Pure helpers (buildDays, validateLegs, packingList, needsWeatherRefresh, applyWeather, newTrip) don't touch
// Supabase; the CRUD functions (listTrips, loadTrip, saveTrip, deleteTrip) do.
import { supabase } from 'Lib/supabase'
import { BUCKET, CATEGORIES, getOwnerId } from './data'
import { addDays, daysBetween, isForecastRange, isISODate, todayISO, weatherChanged } from './weather'
import { isManual, validateManualTrip } from './manualTrip'

export const MAX_TRIP_DAYS = 30
export const MAX_LEGS = 8
export const ACTIVITIES = ['Sightseeing', 'Beach', 'Hiking', 'Nice dinner', 'Travel day', 'Work', 'Relaxed']
const DEFAULT_ACTIVITY = 'Sightseeing'
const TRAVEL_ACTIVITY = 'Travel day'
const FORECAST_MAX_AGE_MS = 12 * 60 * 60 * 1000
const ID_RE = /^[a-z0-9][a-z0-9-]{7,63}$/
const MAX_LIST = 100

// ---------------------------------------------------------------- storage helpers

function bucket() {
  return supabase.storage.from(BUCKET)
}

function fail(error, fallback) {
  const msg = (error && error.message) || fallback
  return new Error(/bucket not found/i.test(msg) ? 'Wardrobe storage is not set up yet. Run supabase/004-wardrobe.sql.' : msg)
}

function uuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const b = new Uint8Array(16)
  crypto.getRandomValues(b)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

function checkId(id) {
  const s = String(id || '').toLowerCase()
  if (!ID_RE.test(s)) throw new Error('Invalid trip id.')
  return s
}

async function tripPath(id) {
  return `${await getOwnerId()}/trips/${checkId(id)}.json`
}

async function readJSON(path) {
  const { data, error } = await bucket().download(path)
  if (error || !data) return { error }
  try {
    return { json: JSON.parse(await data.text()) }
  } catch (e) {
    return { error: new Error('The trip file is damaged.') }
  }
}

// ---------------------------------------------------------------- legs → days (pure)

/**
 * Checks legs: 1..8 legs, each { city, lat, lon, from, to } with valid dates from ≤ to; sorted by `from`
 * they must be back-to-back (next.from = previous.to + 1 day — no overlap, no gap); ≤ 30 days in total.
 * Returns an error message, or null when valid.
 */
export function validateLegs(legs) {
  if (!Array.isArray(legs) || legs.length === 0) return 'Add at least one city.'
  if (legs.length > MAX_LEGS) return `A trip can have at most ${MAX_LEGS} cities.`
  for (const leg of legs) {
    const name = (leg && leg.city) || 'a city'
    if (!leg || !String(leg.city || '').trim()) return 'Every stop needs a city.'
    if (typeof leg.lat !== 'number' || typeof leg.lon !== 'number') return `Pick ${name} from the search results.`
    if (!isISODate(leg.from) || !isISODate(leg.to)) return `Set the dates for ${name}.`
    if (leg.to < leg.from) return `${name}: the last day is before the first day.`
  }
  const sorted = sortLegs(legs)
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]
    const cur = sorted[i]
    const gap = daysBetween(prev.to, cur.from)
    if (gap < 1) return `${prev.city} and ${cur.city} overlap. Each day can only be in one city.`
    if (gap > 1) return `There's a gap between ${prev.city} (until ${prev.to}) and ${cur.city} (from ${cur.from}).`
  }
  const total = daysBetween(sorted[0].from, sorted[sorted.length - 1].to) + 1
  if (total > MAX_TRIP_DAYS) return `A trip can be at most ${MAX_TRIP_DAYS} days (this one is ${total}).`
  return null
}

/** Legs sorted by first day (copy). */
export function sortLegs(legs) {
  return (legs || []).slice().sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
}

/**
 * One day per date across the legs (throws the validateLegs message when invalid).
 * New days: activity 'Travel day' on the first and last day (single-day trips too), else 'Sightseeing';
 * evening false; weather/outfit/eveningOutfit null; edited false.
 * prevDays (optional, e.g. when editing a trip): a day whose date AND city are unchanged is kept as is
 * (activity, evening, weather, outfits, edited).
 * → [{ date, city, activity, evening, weather, outfit, eveningOutfit, edited }]
 */
export function buildDays(legs, prevDays = []) {
  const err = validateLegs(legs)
  if (err) throw new Error(err)
  const keep = {}
  ;(prevDays || []).forEach((d) => {
    if (d && d.date) keep[`${d.date}|${d.city}`] = d
  })
  const sorted = sortLegs(legs)
  const first = sorted[0].from
  const last = sorted[sorted.length - 1].to
  const days = []
  sorted.forEach((leg) => {
    const n = daysBetween(leg.from, leg.to)
    for (let i = 0; i <= n; i += 1) {
      const date = addDays(leg.from, i)
      const prev = keep[`${date}|${leg.city}`]
      days.push(
        prev
          ? { ...prev }
          : {
              date,
              city: leg.city,
              activity: date === first || date === last ? TRAVEL_ACTIVITY : DEFAULT_ACTIVITY,
              evening: false,
              weather: null,
              outfit: null,
              eveningOutfit: null,
              edited: false,
            }
      )
    }
  })
  return days
}

/** A new (unsaved) trip object. legs must be valid (buildDays throws otherwise). */
export function newTrip({ name, country, countryCode, legs }) {
  const sorted = sortLegs(legs).map((l) => ({
    city: l.city,
    admin1: l.admin1 || '',
    lat: l.lat,
    lon: l.lon,
    from: l.from,
    to: l.to,
  }))
  return {
    id: uuid(),
    name: String(name || '').trim() || `${country || 'My'} trip`,
    country: country || '',
    countryCode: (countryCode || '').toUpperCase(),
    legs: sorted,
    days: buildDays(sorted),
    guidance: null,
    packed: {},
    createdAt: null,
    updatedAt: null,
    weatherFetchedAt: null,
  }
}

// ---------------------------------------------------------------- weather refresh (pure)

/**
 * True when the trip's weather should be re-fetched (call getTripWeather(trip.legs) then applyWeather):
 * - a leg now qualifies for the real forecast but some of its days are 'typical' or missing, or
 * - a day has no weather (earlier fetch failed), or
 * - forecast days not yet past were fetched more than 12 h ago.
 * Past trips (last day before today) never need a refresh.
 */
export function needsWeatherRefresh(trip, now = new Date()) {
  if (!trip || !Array.isArray(trip.legs) || !Array.isArray(trip.days) || !trip.days.length) return false
  const today = todayISO(now)
  const legs = sortLegs(trip.legs)
  if (!legs.length || legs[legs.length - 1].to < today) return false
  const byDate = {}
  trip.days.forEach((d) => {
    byDate[d.date] = d
  })
  if (trip.days.some((d) => !d.weather)) return true
  const fetchedAt = Date.parse(trip.weatherFetchedAt || '') || 0
  const stale = now.getTime() - fetchedAt > FORECAST_MAX_AGE_MS
  return legs.some((leg) => {
    const n = daysBetween(leg.from, leg.to)
    const legDays = []
    for (let i = 0; i <= n; i += 1) legDays.push(byDate[addDays(leg.from, i)])
    if (isForecastRange(leg.from, leg.to, today) && legDays.some((d) => !d || !d.weather || d.weather.source !== 'forecast')) {
      return true
    }
    return stale && legDays.some((d) => d && d.weather && d.weather.source === 'forecast' && d.date >= today)
  })
}

/**
 * Puts fresh weather on the trip's days. byDate: from getTripWeather(); dates missing from it
 * (failed legs) keep their old weather. Outfits are NOT changed.
 * → { trip (new object, weatherFetchedAt = now), changedDates: dates that have an outfit and whose weather
 *     changed enough to re-plan (weatherChanged) — for the "Re-plan changed days" banner }.
 */
export function applyWeather(trip, byDate, now = new Date()) {
  const changedDates = []
  const days = (trip.days || []).map((d) => {
    if (!byDate || !Object.prototype.hasOwnProperty.call(byDate, d.date)) return d
    const w = byDate[d.date]
    if ((d.outfit || d.eveningOutfit) && weatherChanged(d.weather, w)) changedDates.push(d.date)
    return { ...d, weather: w }
  })
  return { trip: { ...trip, days, weatherFetchedAt: now.toISOString() }, changedDates }
}

// ---------------------------------------------------------------- packing list (pure)

/**
 * Unique items across all day + evening outfits, grouped by category.
 * items: the closet rows ([{ id, category, ... }]) to resolve categories; ids not in the closet
 * (deleted items) go to group 'other' with item null.
 * → { groups: [{ category, entries: [{ id, item, days, dates, packed }] }], total, packedCount, unused }
 *   unused: [{ id, item }] picked (trip.packIds) closet items not worn on any day (outerwear left out when
 *   trip.noJacket), in CATEGORIES order.
 *   days = number of distinct dates the item is worn (day + evening on one date count once).
 *   Groups follow CATEGORIES order (top, bottom, shoes, outerwear, accessory, other); entries most-used first.
 */
export function packingList(trip, items = []) {
  const byId = {}
  ;(items || []).forEach((it) => {
    if (it && it.id) byId[String(it.id).toLowerCase()] = it
  })
  const uses = {} // id -> Set(dates)
  ;((trip && trip.days) || []).forEach((d) => {
    ;[d.outfit, d.eveningOutfit].forEach((o) => {
      ;((o && o.itemIds) || []).forEach((raw) => {
        const id = String(raw).toLowerCase()
        if (!uses[id]) uses[id] = new Set()
        uses[id].add(d.date)
      })
    })
  })
  const packed = (trip && trip.packed) || {}
  const groups = {}
  Object.keys(uses).forEach((id) => {
    const item = byId[id] || null
    const category = item && CATEGORIES.includes(item.category) ? item.category : 'other'
    const dates = Array.from(uses[id]).sort()
    if (!groups[category]) groups[category] = []
    groups[category].push({ id, item, days: dates.length, dates, packed: !!packed[id] })
  })
  const order = CATEGORIES.concat('other')
  const out = order
    .filter((c) => groups[c])
    .map((category) => ({
      category,
      entries: groups[category].sort((a, b) => b.days - a.days || (a.dates[0] < b.dates[0] ? -1 : 1)),
    }))
  const total = out.reduce((n, g) => n + g.entries.length, 0)
  const packedCount = out.reduce((n, g) => n + g.entries.filter((e) => e.packed).length, 0)
  const unused = []
  ;(Array.isArray(trip && trip.packIds) ? trip.packIds : []).forEach((raw) => {
    const id = String(raw).toLowerCase()
    const item = byId[id]
    if (!item || uses[id] || unused.some((u) => u.id === id)) return
    if (trip.noJacket && item.category === 'outerwear') return
    unused.push({ id, item })
  })
  const rank = (u) => (CATEGORIES.includes(u.item.category) ? CATEGORIES.indexOf(u.item.category) : CATEGORIES.length)
  unused.sort((a, b) => rank(a) - rank(b))
  return { groups: out, total, packedCount, unused }
}

// ---------------------------------------------------------------- CRUD (Supabase storage)

/** Throws when a trip breaks the limits (≤ 30 days, ≤ 8 legs) or is malformed. Manual trips: manualTrip.js rules. */
function checkTrip(trip) {
  if (!trip || typeof trip !== 'object') throw new Error('Nothing to save.')
  if (isManual(trip)) {
    const err = validateManualTrip(trip)
    if (err) throw new Error(err)
    return
  }
  if (trip.kind !== undefined && trip.kind !== 'planned') throw new Error('Unknown kind of trip.')
  if (!Array.isArray(trip.legs) || trip.legs.length === 0) throw new Error('Add at least one city.')
  if (trip.legs.length > MAX_LEGS) throw new Error(`A trip can have at most ${MAX_LEGS} cities.`)
  if (!Array.isArray(trip.days) || trip.days.length === 0) throw new Error('This trip has no days.')
  if (trip.days.length > MAX_TRIP_DAYS) throw new Error(`A trip can be at most ${MAX_TRIP_DAYS} days.`)
}

/**
 * Upserts {uid}/trips/{id}.json. Assigns id / createdAt when missing, sets updatedAt.
 * → the saved trip (new object).
 */
export async function saveTrip(trip) {
  checkTrip(trip)
  const now = new Date().toISOString()
  const saved = { ...trip, id: trip.id ? checkId(trip.id) : uuid(), createdAt: trip.createdAt || now, updatedAt: now }
  const path = await tripPath(saved.id)
  const blob = new Blob([JSON.stringify(saved)], { type: 'application/json' })
  const { error } = await bucket().upload(path, blob, { contentType: 'application/json', cacheControl: '0', upsert: true })
  if (error) throw fail(error, 'Could not save the trip.')
  return saved
}

/** The full trip JSON. Throws 'Trip not found.' when it doesn't exist. */
export async function loadTrip(id) {
  const path = await tripPath(id)
  const { json, error } = await readJSON(path)
  if (!json) {
    const msg = (error && error.message) || ''
    if (!error || /not found|object not found|404|\{\}/i.test(msg)) throw new Error('Trip not found.')
    throw fail(error, 'Could not load the trip.')
  }
  return json
}

/** All trips (full JSON, damaged files skipped), latest start date first. */
export async function listTrips() {
  const uid = await getOwnerId()
  const { data, error } = await bucket().list(`${uid}/trips`, { limit: MAX_LIST, sortBy: { column: 'updated_at', order: 'desc' } })
  if (error) throw fail(error, 'Could not load your trips.')
  const files = (data || []).filter((o) => /\.json$/.test(o.name) && ID_RE.test(o.name.replace(/\.json$/, '')))
  const trips = await Promise.all(files.map(async (o) => (await readJSON(`${uid}/trips/${o.name}`)).json || null))
  // Manual trips have no dates: they sort by the day they were created.
  const start = (t) =>
    isManual(t) ? t.startDate || String(t.createdAt || '').slice(0, 10) : (t.days && t.days[0] && t.days[0].date) || (t.legs && t.legs[0] && t.legs[0].from) || ''
  return trips.filter((t) => t && t.id).sort((a, b) => (start(a) < start(b) ? 1 : start(a) > start(b) ? -1 : 0))
}

export async function deleteTrip(id) {
  const path = await tripPath(id)
  const { error } = await bucket().remove([path])
  if (error) throw fail(error, 'Could not delete the trip.')
}
