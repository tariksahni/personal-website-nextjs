// Trip weather (browser) via Open-Meteo — free, no API key. No Supabase / app imports (pure + fetch).
//
//   geocoding  https://geocoding-api.open-meteo.com/v1/search
//   forecast   https://api.open-meteo.com/v1/forecast        (used when EVERY date of a leg is in the forecast window)
//   archive    https://archive-api.open-meteo.com/v1/archive (otherwise: "typical" = same month-day, last 3 years)
//
// Dates are 'YYYY-MM-DD' strings throughout. All date maths is done in UTC on those strings, so the
// user's timezone / DST never shifts a day. "Today" is the user's local calendar date (todayISO()).
// Temperatures are °C, precipitation mm.
export { searchCountries, countryName, flagEmoji, getCountry, COUNTRIES } from './countries'

const GEO_URL = 'https://geocoding-api.open-meteo.com/v1/search'
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast'
const ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive'

/** Forecast covers today + 15 days (16 days). */
export const FORECAST_DAYS = 16
/** Forecast API also serves recent past days (trip already started); older dates use "typical". */
const FORECAST_PAST_DAYS = 30
/** The archive (ERA5) lags real time by ~5 days. */
const ARCHIVE_LAG_DAYS = 7
export const TYPICAL_YEARS = 3
/** A typical day counts as rainy for a year when that year had more than this much rain. */
const RAIN_DAY_MM = 1

const GEO_TIMEOUT_MS = 8000
const FORECAST_TIMEOUT_MS = 10000
const ARCHIVE_TIMEOUT_MS = 15000

// ---------------------------------------------------------------- dates ('YYYY-MM-DD', UTC maths)

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DAY_MS = 86400000

/** True for a real calendar date in 'YYYY-MM-DD' form (rejects 2026-02-30). */
export function isISODate(s) {
  const m = DATE_RE.exec(String(s || ''))
  if (!m) return false
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]
}

function toUTC(s) {
  const m = DATE_RE.exec(s)
  if (!m || !isISODate(s)) throw new Error(`Invalid date: ${s}`)
  return Date.UTC(+m[1], +m[2] - 1, +m[3])
}

function fromUTC(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

/** date + n days. */
export function addDays(date, n) {
  return fromUTC(toUTC(date) + n * DAY_MS)
}

/** Whole days from a to b (b - a). */
export function daysBetween(a, b) {
  return Math.round((toUTC(b) - toUTC(a)) / DAY_MS)
}

/** Every date from..to inclusive ([] if to < from). */
export function dateRange(from, to) {
  const n = daysBetween(from, to)
  const out = []
  for (let i = 0; i <= n; i += 1) out.push(addDays(from, i))
  return out
}

/** The user's local calendar date as 'YYYY-MM-DD'. */
export function todayISO(now = new Date()) {
  const p = (x) => String(x).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

function isLeap(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
}

/** The same month-day `k` years earlier; Feb 29 → Feb 28 in non-leap years. */
export function shiftYears(date, k) {
  const y = Number(date.slice(0, 4)) - k
  let md = date.slice(5)
  if (md === '02-29' && !isLeap(y)) md = '02-28'
  return `${String(y).padStart(4, '0')}-${md}`
}

/**
 * True when every date from..to can use the real forecast: from ≥ today-30 and to ≤ today+15.
 * (Plan rule: a leg uses the forecast only when ALL its dates are within 16 days of today.)
 */
export function isForecastRange(from, to, today = todayISO()) {
  return daysBetween(today, to) <= FORECAST_DAYS - 1 && daysBetween(today, from) >= -FORECAST_PAST_DAYS
}

// ---------------------------------------------------------------- fetch helpers

async function getJSON(url, timeoutMs, what) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null
  let res
  try {
    res = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined)
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error(`The weather service took too long (${what}). Please try again.`)
    throw new Error("Couldn't reach the weather service. Check your connection.")
  } finally {
    if (timer) clearTimeout(timer)
  }
  let json = null
  try {
    json = await res.json()
  } catch (e) {
    json = null
  }
  if (!res.ok || !json || json.error) {
    const reason = json && json.reason ? `: ${json.reason}` : ''
    throw new Error(`The weather service couldn't answer (${what}${reason}).`)
  }
  return json
}

function qs(params) {
  return Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
    .join('&')
}

const round1 = (x) => Math.round(x * 10) / 10
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null)

// ---------------------------------------------------------------- geocoding

/**
 * City search within one country (Open-Meteo geocoding, max 5 results).
 * → [{ name, admin1, country, countryCode, lat, lon, timezone }]. Queries under 2 characters return [].
 */
export async function searchCities(name, countryCode) {
  const q = String(name || '').trim()
  if (q.length < 2) return []
  const url = `${GEO_URL}?${qs({ name: q, count: 5, language: 'en', format: 'json', countryCode: (countryCode || '').toUpperCase() })}`
  const json = await getJSON(url, GEO_TIMEOUT_MS, 'city search')
  return (json.results || [])
    .filter((r) => num(r.latitude) !== null && num(r.longitude) !== null)
    .map((r) => ({
      name: r.name || '',
      admin1: r.admin1 || '',
      country: r.country || '',
      countryCode: (r.country_code || '').toUpperCase(),
      lat: r.latitude,
      lon: r.longitude,
      timezone: r.timezone || '',
    }))
}

/** "Paris, Île-de-France" (admin1 omitted when empty or equal to the name). */
export function cityLabel(c) {
  if (!c) return ''
  const name = c.name || c.city || ''
  return c.admin1 && c.admin1 !== name ? `${name}, ${c.admin1}` : name
}

// ---------------------------------------------------------------- daily weather

const DAILY_FORECAST = 'temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,weather_code'
const DAILY_ARCHIVE = 'temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code'

async function fetchForecast(lat, lon, from, to) {
  const url = `${FORECAST_URL}?${qs({ latitude: lat, longitude: lon, daily: DAILY_FORECAST, timezone: 'auto', start_date: from, end_date: to })}`
  const { daily } = await getJSON(url, FORECAST_TIMEOUT_MS, 'forecast')
  const time = (daily && daily.time) || []
  const byDate = {}
  time.forEach((date, i) => {
    byDate[date] = {
      date,
      min: num(daily.temperature_2m_min[i]) === null ? null : round1(daily.temperature_2m_min[i]),
      max: num(daily.temperature_2m_max[i]) === null ? null : round1(daily.temperature_2m_max[i]),
      rainPct: num(daily.precipitation_probability_max && daily.precipitation_probability_max[i]),
      rainMm: num(daily.precipitation_sum[i]) === null ? null : round1(daily.precipitation_sum[i]),
      code: num(daily.weather_code[i]),
      source: 'forecast',
    }
  })
  return dateRange(from, to).map((date) => byDate[date] || null)
}

/** One archive request: { 'YYYY-MM-DD': { max, min, mm, code } } for that (past) range. */
async function fetchArchive(lat, lon, from, to) {
  const url = `${ARCHIVE_URL}?${qs({ latitude: lat, longitude: lon, daily: DAILY_ARCHIVE, timezone: 'auto', start_date: from, end_date: to })}`
  const { daily } = await getJSON(url, ARCHIVE_TIMEOUT_MS, 'past weather')
  const out = {}
  ;((daily && daily.time) || []).forEach((date, i) => {
    out[date] = {
      max: num(daily.temperature_2m_max[i]),
      min: num(daily.temperature_2m_min[i]),
      mm: num(daily.precipitation_sum[i]),
      code: num(daily.weather_code[i]),
    }
  })
  return out
}

/**
 * Year offsets k (k years before each trip date) for the typical average: the 3 most recent years whose
 * shifted range ends before the archive lag. Using one k for a whole leg keeps a Dec→Jan leg contiguous.
 */
export function typicalOffsets(from, to, today = todayISO()) {
  const latest = addDays(today, -ARCHIVE_LAG_DAYS)
  let k = Math.max(1, Number(from.slice(0, 4)) - (Number(today.slice(0, 4)) - 1))
  while (shiftYears(to, k) > latest) k += 1
  return Array.from({ length: TYPICAL_YEARS }, (_, i) => k + i)
}

function mostCommon(codes) {
  const counts = {}
  codes.forEach((c) => {
    counts[c] = (counts[c] || 0) + 1
  })
  let best = null
  Object.keys(counts).forEach((c) => {
    const n = Number(c)
    // Ties → the higher (more severe) WMO code, so a 1-1-1 split doesn't hide rain.
    if (best === null || counts[c] > counts[best] || (counts[c] === counts[best] && n > Number(best))) best = c
  })
  return best === null ? null : Number(best)
}

/**
 * Averages the same calendar date across years.
 * samples: [{ max, min, mm, code }] (nulls allowed) → { min, max, rainPct, rainMm, code, years } or null.
 * rainPct = share of years with > 1 mm rain (0–100).
 */
export function averageTypical(date, samples) {
  const ok = (samples || []).filter((s) => s && num(s.max) !== null && num(s.min) !== null)
  if (!ok.length) return null
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length
  const mms = ok.map((s) => num(s.mm)).filter((x) => x !== null)
  const codes = ok.map((s) => num(s.code)).filter((x) => x !== null)
  return {
    date,
    min: round1(avg(ok.map((s) => s.min))),
    max: round1(avg(ok.map((s) => s.max))),
    rainPct: mms.length ? Math.round((100 * mms.filter((x) => x > RAIN_DAY_MM).length) / mms.length) : null,
    rainMm: mms.length ? round1(avg(mms)) : null,
    code: mostCommon(codes),
    source: 'typical',
    years: ok.length,
  }
}

async function fetchTypical(lat, lon, from, to, today) {
  const ks = typicalOffsets(from, to, today)
  // One archive request per year (3 in parallel); a failed year is skipped, all failing throws.
  const results = await Promise.allSettled(ks.map((k) => fetchArchive(lat, lon, shiftYears(from, k), shiftYears(to, k))))
  const years = []
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') years.push({ k: ks[i], data: r.value })
  })
  if (!years.length) throw results[0].reason
  return dateRange(from, to).map((date) => averageTypical(date, years.map((y) => y.data[shiftYears(date, y.k)] || null)))
}

/**
 * Expected weather for each date from..to at (lat, lon):
 * → [{ date, min, max, rainPct, rainMm, code, source: 'forecast'|'typical' } | null] (null = no data that day).
 * Uses the forecast only when every date is in the forecast window, otherwise the 3-year typical.
 * Throws a friendly Error when the weather service fails. Max 31 days per call.
 */
export async function getDailyWeather({ lat, lon, from, to, today = todayISO() }) {
  if (num(lat) === null || num(lon) === null) throw new Error('This city has no location.')
  if (!isISODate(from) || !isISODate(to) || to < from) throw new Error('Invalid dates.')
  if (daysBetween(from, to) > 30) throw new Error('Too many days for one weather lookup.')
  return isForecastRange(from, to, today) ? fetchForecast(lat, lon, from, to) : fetchTypical(lat, lon, from, to, today)
}

/**
 * Weather for all legs of a trip, legs fetched in parallel; a failed leg doesn't fail the rest.
 * legs: [{ lat, lon, from, to }] → { byDate: { date: weather|null }, failed: [{ index, error }] }.
 * Dates of a failed leg are absent from byDate (UI: "Weather unavailable").
 */
export async function getTripWeather(legs, today = todayISO()) {
  const results = await Promise.allSettled(
    (legs || []).map((leg) => getDailyWeather({ lat: leg.lat, lon: leg.lon, from: leg.from, to: leg.to, today }))
  )
  const byDate = {}
  const failed = []
  results.forEach((r, index) => {
    if (r.status === 'fulfilled') {
      r.value.forEach((w, i) => {
        byDate[addDays(legs[index].from, i)] = w
      })
    } else {
      failed.push({ index, error: (r.reason && r.reason.message) || 'Weather unavailable.' })
    }
  })
  return { byDate, failed }
}

// ---------------------------------------------------------------- WMO weather codes

const WMO = [
  [[0], '☀️', 'Clear'],
  [[1], '🌤️', 'Mostly clear'],
  [[2], '⛅', 'Partly cloudy'],
  [[3], '☁️', 'Cloudy'],
  [[45, 48], '🌫️', 'Fog'],
  [[51, 53, 55], '🌦️', 'Drizzle'],
  [[56, 57], '🌧️', 'Freezing drizzle'],
  [[61], '🌦️', 'Light rain'],
  [[63], '🌧️', 'Rain'],
  [[65], '🌧️', 'Heavy rain'],
  [[66, 67], '🌧️', 'Freezing rain'],
  [[71], '🌨️', 'Light snow'],
  [[73], '🌨️', 'Snow'],
  [[75], '❄️', 'Heavy snow'],
  [[77], '🌨️', 'Snow grains'],
  [[80], '🌦️', 'Showers'],
  [[81], '🌧️', 'Rain showers'],
  [[82], '⛈️', 'Violent showers'],
  [[85, 86], '🌨️', 'Snow showers'],
  [[95], '⛈️', 'Thunderstorm'],
  [[96, 99], '⛈️', 'Thunderstorm with hail'],
]

/** WMO weather code → { emoji, text }. Unknown / null → { emoji: '🌡️', text: 'Unknown' }. */
export function weatherLabel(code) {
  const c = num(code)
  const hit = c === null ? null : WMO.find(([codes]) => codes.includes(c))
  return hit ? { emoji: hit[1], text: hit[2] } : { emoji: '🌡️', text: 'Unknown' }
}

/** True when a day's weather changed enough to re-plan its outfit (≥ 4 °C on min/max, rain ±30 pts, or new source). */
export function weatherChanged(a, b) {
  if (!a || !b) return !!a !== !!b
  if (a.source !== b.source) return true
  const d = (x, y) => (num(x) === null || num(y) === null ? 0 : Math.abs(x - y))
  return d(a.max, b.max) >= 4 || d(a.min, b.min) >= 4 || d(a.rainPct, b.rainPct) >= 30
}
