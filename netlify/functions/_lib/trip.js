// Job type "trip": day-by-day travel outfits (+ optional evening looks and "what to wear there" guidance) from the
// owner's closet, with VISION (same closet labels + signed photo URLs as _lib/suggest.js).
//
// params {
//   country: string (<= 80),
//   days: [{ date: 'YYYY-MM-DD', city: string (<= 80), activity?: string (<= 60), evening?: boolean,
//            weather?: { min, max, rainPct, rainMm, code, source: 'forecast'|'typical' } | null }]   1..30, unique dates
//   onlyDates?: ['YYYY-MM-DD']                 plan only these days (default: every day that isn't fixed)
//   keep?: { [date]: [itemId, ...] }           pieces that must be in that day's outfit (<= 6; one per category,
//                                              accessories <= 2). Must be tagged closet items.
//   fixed?: { [date]: { itemIds: [...], eveningItemIds?: [...] } }   days the AI must not change (edited by hand, or —
//                                              with onlyDates — the rest of the current plan). They count towards
//                                              top usage; unknown/deleted item ids in them are ignored.
//   includeGuidance?: boolean                  default: true without onlyDates, false with onlyDates
//   noJacket?: boolean                         no outerwear at all (hidden from the model, dropped from keep/fixed)
//   packIds?: [itemId, ...]                    (<= 200) the clothes the owner is packing: the model sees ONLY these;
//                                              keep / fixed ids outside them are dropped; needs >= 1 top and bottom
//                                              (422). Combined with noJacket, outerwear stays hidden even if picked.
// }
//
// Result (wardrobe-ai-status → result):
//   { country, generatedAt, guidance: { summary, pack[], avoid[] } | null,
//     days: [{ date, item_ids: [uuid] | null, name, reason, message?, warning?,
//              evening?: { item_ids, name, reason } | null, eveningMessage?, eveningWarning? }],   only planned days
//     topRepeats, topsAvailable, daysCounted, notEnoughTops, note }
//
// Top rules (validated server-side, chronologically; fixed days are never rejected):
//   - Daytime: a different top every day across the whole trip, fixed days included (counted = fixed ∪ planned).
//   - If tops < days: at most (days − tops) repeats, a repeated top never on a calendar-adjacent day of another use
//     (except a closet with a single top) and at least max(2, ceil(tops/2)) days after/before its other uses (≈ "the
//     top worn longest ago"). A kept top (keep) is exempt from these checks but still counted.
//   - Evening: the evening top may be that day's top. A DIFFERENT evening top must be unused elsewhere (and then
//     counts for uniqueness) only when tops >= days + evening outfits; otherwise evening tops are free.
//   - Jacket: on cold/rainy days (max < 15°C or rain >= 50%) one outerwear piece if the closet has any — required in
//     the prompt, checked softly (a day without one is kept, with `warning` / `eveningWarning`).
//   - Keep-items must all be in that day's outfit.
// Invalid days (or only their evening) get ONE repair round — a chained follow-up response (jobs.js continueWith)
// listing each problem and the tops still allowed; the accepted parts stay locked. Still invalid → item_ids: null
// (or evening: null) with `message` / `eveningMessage`.
const { HttpError } = require('./http')
const { storageClient } = require('./storage')
const { restClient } = require('./rest')
const { continueWith } = require('./jobs')
const { validateOutfits, imageDetail, FIT_RULE, UUID_RE, SIGN_TTL, validDate, shuffle, label } = require('./suggest')

const MAX_DAYS = 30
const MAX_COUNTRY = 80
const MAX_CITY = 80
const MAX_ACTIVITY = 60
const MAX_KEEP = 6
const MAX_FIXED_ITEMS = 8
const MAX_PACK = 200
const COLD_MAX_C = 15
const RAINY_PCT = 50
const FAILED_MSG = "The AI couldn't plan this day. Pick it yourself or ask the AI to redo it."
const FAILED_EVENING_MSG = "The AI couldn't plan this evening. Pick it yourself or ask the AI to redo it."
const JACKET_WARNING = 'Cold or rainy day — consider adding a jacket.'
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const CAT_LIMIT = { top: 1, bottom: 1, shoes: 1, outerwear: 1, accessory: 2 }

// WMO weather codes (Open-Meteo) → short text for the prompt.
function weatherText(code) {
  if (!Number.isInteger(code)) return ''
  if (code === 0) return 'clear'
  if (code <= 3) return 'partly cloudy'
  if (code <= 48) return 'fog'
  if (code <= 57) return 'drizzle'
  if (code <= 67) return 'rain'
  if (code <= 77) return 'snow'
  if (code <= 82) return 'rain showers'
  if (code <= 86) return 'snow showers'
  return 'thunderstorm'
}

// ---------------------------------------------------------------- params

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const bad = (msg) => new HttpError(400, msg)

function num(v, lo, hi) {
  return typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * 10) / 10 : null
}

function parseWeather(w) {
  if (w === undefined || w === null) return null
  if (!isObj(w)) throw bad('weather must be an object or null.')
  const out = {
    min: num(w.min, -90, 60),
    max: num(w.max, -90, 60),
    rainPct: num(w.rainPct, 0, 100),
    rainMm: num(w.rainMm, 0, 2000),
    code: Number.isInteger(w.code) && w.code >= 0 && w.code <= 99 ? w.code : null,
    source: w.source === 'forecast' || w.source === 'typical' ? w.source : null,
  }
  return Object.values(out).some((v) => v !== null) ? out : null
}

function text(v, max, what, required) {
  if (v === undefined || v === null) {
    if (required) throw bad(`${what} is required.`)
    return ''
  }
  if (typeof v !== 'string') throw bad(`${what} must be text.`)
  const t = v.trim()
  if (required && !t) throw bad(`${what} is required.`)
  if (t.length > max) throw bad(`${what} must be at most ${max} characters.`)
  return t
}

function idList(v, max, what, min = 1) {
  if (!Array.isArray(v) || v.length < min || v.length > max || !v.every((id) => typeof id === 'string' && UUID_RE.test(id.trim()))) {
    throw bad(`${what} must be a list of ${min ? `1-${max}` : `up to ${max}`} closet item ids.`)
  }
  return [...new Set(v.map((id) => id.trim().toLowerCase()))]
}

function parseParams(p) {
  const country = text(p.country, MAX_COUNTRY, 'country', true)
  if (!Array.isArray(p.days) || !p.days.length) throw bad('days must be a non-empty list.')
  if (p.days.length > MAX_DAYS) throw bad(`A trip can have at most ${MAX_DAYS} days.`)
  const days = p.days.map((d, i) => {
    if (!isObj(d)) throw bad(`days[${i}] must be an object.`)
    if (!validDate(d.date)) throw bad(`days[${i}].date must be YYYY-MM-DD.`)
    return {
      date: d.date,
      city: text(d.city, MAX_CITY, `days[${i}].city`, true),
      activity: text(d.activity, MAX_ACTIVITY, `days[${i}].activity`, false),
      evening: d.evening === true,
      weather: parseWeather(d.weather),
    }
  })
  days.sort((a, b) => (a.date < b.date ? -1 : 1))
  const dates = new Set(days.map((d) => d.date))
  if (dates.size !== days.length) throw bad('Each date can appear only once in days.')
  const tripDate = (s, what) => {
    if (!validDate(s)) throw bad(`${what} must be YYYY-MM-DD.`)
    if (!dates.has(s)) throw bad(`${what} (${s}) is not one of the trip days.`)
    return s
  }

  let onlyDates = null
  if (p.onlyDates !== undefined && p.onlyDates !== null) {
    if (!Array.isArray(p.onlyDates) || !p.onlyDates.length || p.onlyDates.length > MAX_DAYS) {
      throw bad(`onlyDates must be a list of 1-${MAX_DAYS} trip dates.`)
    }
    onlyDates = [...new Set(p.onlyDates.map((s) => tripDate(s, 'onlyDates')))].sort()
  }

  const fixed = {}
  if (p.fixed !== undefined && p.fixed !== null) {
    if (!isObj(p.fixed)) throw bad('fixed must be an object of { date: { itemIds, eveningItemIds? } }.')
    for (const [date, f] of Object.entries(p.fixed)) {
      tripDate(date, 'fixed date')
      if (!isObj(f)) throw bad(`fixed.${date} must be { itemIds, eveningItemIds? }.`)
      fixed[date] = {
        itemIds: idList(f.itemIds, MAX_FIXED_ITEMS, `fixed.${date}.itemIds`),
        eveningItemIds: f.eveningItemIds === undefined || f.eveningItemIds === null ? null : idList(f.eveningItemIds, MAX_FIXED_ITEMS, `fixed.${date}.eveningItemIds`, 0),
      }
    }
  }

  const keep = {}
  if (p.keep !== undefined && p.keep !== null) {
    if (!isObj(p.keep)) throw bad('keep must be an object of { date: [itemId, ...] }.')
    for (const [date, ids] of Object.entries(p.keep)) {
      tripDate(date, 'keep date')
      if (fixed[date]) throw bad(`${date} is fixed; it can't also have pieces to keep.`)
      const list = idList(ids, MAX_KEEP, `keep.${date}`, 0)
      if (list.length) keep[date] = list
    }
  }

  const targets = onlyDates || days.map((d) => d.date).filter((d) => !fixed[d])
  for (const d of targets) if (fixed[d]) throw bad(`${d} is fixed; it can't also be re-planned.`)
  const includeGuidance = typeof p.includeGuidance === 'boolean' ? p.includeGuidance : !onlyDates
  if (!targets.length && !includeGuidance) throw bad('Nothing to plan: every day is fixed.')
  const noJacket = p.noJacket === true
  const packIds = p.packIds === undefined || p.packIds === null ? null : idList(p.packIds, MAX_PACK, 'packIds')
  return { country, days, onlyDates, fixed, keep, targets, includeGuidance, noJacket, packIds }
}

// ---------------------------------------------------------------- weather helpers

function isColdOrRainy(w) {
  if (!w) return false
  return (w.max !== null && w.max < COLD_MAX_C) || (w.rainPct !== null && w.rainPct >= RAINY_PCT)
}

function weatherLine(w) {
  if (!w) return 'weather unknown'
  const bits = []
  if (w.min !== null || w.max !== null) bits.push(`${w.min ?? '?'}–${w.max ?? '?'}°C`)
  if (w.rainPct !== null) bits.push(`rain chance ${w.rainPct}%${w.rainMm !== null ? ` (${w.rainMm} mm)` : ''}`)
  const t = weatherText(w.code)
  if (t) bits.push(t)
  if (w.source === 'typical') bits.push('typical for the season, not a forecast')
  return bits.join(', ') || 'weather unknown'
}

function weekday(date) {
  return WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()]
}

const dayDiff = (a, b) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000)

// ---------------------------------------------------------------- evaluation (pure)

const topOfIds = (cat, ids) => (ids || []).find((id) => cat.get(id) === 'top') || null

/**
 * Validates candidate day/evening outfits against the rules, in date order, on top of `locked` outfits (fixed days
 * + parts already accepted). ctx: { items: [[sid, id, category]], short, tops, repeatsAllowed, strictEvening,
 * dayInfo: { [date]: { evening, cold } }, keep: { [date]: [id] }, hasOuterwear }.
 * locked: [{ date, itemIds|null, eveningItemIds|null }].
 * candidates: [{ date, item_ids, name, reason, evening, dayLocked?, lockedOutfit?, eveningLocked?, lockedEvening? }]
 *   (dayLocked / eveningLocked: that half is already accepted and in `locked`; it's passed through unchanged).
 * The jacket rule is a SOFT check: a missing jacket on a cold/rainy day only adds a warning.
 * Returns { results: { [date]: { outfit|null, problems[], warning, evening?, eveningProblems[], eveningWarning } },
 *           dayUse: Map(top → [dates]), repeats }.
 */
function evaluate(ctx, locked, candidates) {
  const allowed = (ctx.items || []).map(([, id, category]) => ({ id, category }))
  const cat = new Map(allowed.map((i) => [i.id, i.category]))
  const short = ctx.short || {}
  const T = ctx.tops || 0
  const minGap = Math.max(2, Math.ceil(T / 2))
  const dayUse = new Map() // top → [dates] (daytime)
  const eveUse = new Map() // top → [dates] (evening tops that differ from that day's top)
  const push = (m, k, d) => m.set(k, (m.get(k) || []).concat(d))
  let repeats = 0
  for (const l of locked) {
    const t = topOfIds(cat, l.itemIds)
    if (t) {
      if (dayUse.has(t)) repeats += 1
      push(dayUse, t, l.date)
    }
    const et = topOfIds(cat, l.eveningItemIds)
    if (et && et !== t) push(eveUse, et, l.date)
  }
  // Other dates this top is worn on (day; plus evening when evening tops count for uniqueness).
  const usedElsewhere = (t, date) => (dayUse.get(t) || []).concat(ctx.strictEvening ? eveUse.get(t) || [] : []).filter((d) => d !== date)

  const check = (o, cold) => {
    const [valid] = validateOutfits([o], allowed, false, 1)
    if (!valid) return { valid: null, problems: ['breaks the outfit rules (exactly 1 top, 1 bottom, 1 shoes, <= 1 outerwear, <= 2 accessories, closet ids only)'], warning: '' }
    const noJacket = cold && ctx.hasOuterwear && !valid.item_ids.some((id) => cat.get(id) === 'outerwear')
    return { valid, problems: [], warning: noJacket ? JACKET_WARNING : '' }
  }

  const results = {}
  for (const c of [...candidates].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    const info = (ctx.dayInfo || {})[c.date] || {}
    const keep = (ctx.keep || {})[c.date] || []
    const r = { outfit: null, problems: [], warning: '', eveningProblems: [], eveningWarning: '' }
    let top = null
    if (c.dayLocked) {
      r.outfit = c.lockedOutfit
      r.warning = c.lockedWarning || ''
      top = topOfIds(cat, r.outfit.item_ids)
    } else {
      const day = check(c, info.cold)
      if (day.valid) {
        const missing = keep.filter((id) => !day.valid.item_ids.includes(id))
        if (missing.length) day.problems.push(`must include the kept piece(s) ${missing.map((id) => short[id] || id).join(', ')}`)
        const t = topOfIds(cat, day.valid.item_ids)
        const uses = usedElsewhere(t, c.date)
        if (uses.length && !keep.includes(t) && T > 1) {
          if (repeats >= (ctx.repeatsAllowed || 0)) {
            day.problems.push(`top ${short[t] || t} is already worn on ${uses.join(', ')} — use a top not worn on any other day`)
          } else if (uses.some((d) => Math.abs(dayDiff(d, c.date)) < minGap)) {
            day.problems.push(`top ${short[t] || t} was worn too recently (${uses.join(', ')}) — re-use only the top worn longest ago, never on consecutive days`)
          }
        }
        if (!day.problems.length) {
          r.outfit = day.valid
          r.warning = day.warning
          top = t
          if ((dayUse.get(t) || []).some((d) => d !== c.date)) repeats += 1
          push(dayUse, t, c.date)
        }
      }
      r.problems = day.problems
    }

    if (info.evening) {
      r.evening = null
      if (c.eveningLocked) {
        r.evening = c.lockedEvening
        r.eveningWarning = c.lockedEveningWarning || ''
      } else if (!c.evening || !Array.isArray(c.evening.item_ids)) {
        r.eveningProblems.push('is missing (this day needs an evening outfit)')
      } else {
        const ev = check(c.evening, info.cold)
        if (ev.valid) {
          const et = topOfIds(cat, ev.valid.item_ids)
          const uses = usedElsewhere(et, c.date)
          if (ctx.strictEvening && et !== top && uses.length) {
            ev.problems.push(`evening top ${short[et] || et} is worn on ${uses.join(', ')} — use that day's top or a top not worn on any other day`)
          }
          if (!ev.problems.length) {
            r.evening = ev.valid
            r.eveningWarning = ev.warning
            if (et && et !== top) push(eveUse, et, c.date)
          }
        }
        r.eveningProblems = ev.problems
      }
    }
    results[c.date] = r
  }
  return { results, dayUse, repeats }
}

/** Tops the model may use on `date` in the repair round (least recently worn first). */
function allowedTops(ctx, dayUse, date, repeats) {
  const T = ctx.tops || 0
  const minGap = Math.max(2, Math.ceil(T / 2))
  const tops = (ctx.items || []).filter(([, , c]) => c === 'top').map(([, id]) => id)
  const unused = tops.filter((t) => !(dayUse.get(t) || []).some((d) => d !== date))
  if (unused.length || T <= 1) return unused.length ? unused : tops
  if (repeats >= (ctx.repeatsAllowed || 0)) return []
  const last = (t) => (dayUse.get(t) || []).reduce((m, d) => (Math.abs(dayDiff(d, date)) < Math.abs(dayDiff(m, date)) ? d : m), '0000-01-01')
  return tops
    .filter((t) => (dayUse.get(t) || []).every((d) => Math.abs(dayDiff(d, date)) >= minGap))
    .sort((a, b) => Math.abs(dayDiff(last(b), date)) - Math.abs(dayDiff(last(a), date)))
}

// ---------------------------------------------------------------- prompt

const INSTRUCTIONS = `You are a talented personal stylist planning what the user will wear on a trip, using ONLY their OWN closet. You can SEE a photo of every closet item; each photo is preceded by its id and tags. Trust the photo over the tags when they disagree (true colour, fabric, texture, warmth, collar, fit, hem length).
Hard rules:
- Use only item ids from the closet list. Each outfit has exactly one "top" and exactly one "bottom", exactly one "shoes" item if any shoes are listed, at most one "outerwear" item, and at most two "accessory" items.
- Tops: follow the "Tops" rule in the request exactly — normally a DIFFERENT top every day of the trip, fixed days included.
- Include every piece listed as KEEP for that day.
${FIT_RULE}
How to plan:
- Dress for each day's weather: warm/breathable fabrics when hot, layers when cool; when the max is under ${COLD_MAX_C}°C or rain is likely (>= ${RAINY_PCT}%) include one outerwear piece if the closet has any, and prefer closed shoes in rain.
- Dress for each day's activity (sightseeing → comfortable walking shoes; nice dinner → smarter; beach/hiking → practical; travel day → comfortable layers) and for the local culture of the country.
- Evening outfits are for going out that evening: a little smarter, and warmer when the evening is cool. The evening top may be the same as that day's top (e.g. add a jacket) or a different one, as the Tops rule allows.
- Build each outfit deliberately: coherent colour story, balanced textures, matching formality, shoes that suit the bottoms. Vary bottoms and shoes across days where the closet allows, but bottoms, shoes, outerwear and accessories may repeat.
- Respect the user's profile and notes.
Output: JSON matching the schema. One entry in "days" per day to plan. name: 2-4 evocative words. reason: max 25 words (weather + activity + colour/fit; mention the untucked drape when relevant). "evening": an outfit object for days marked EVENING, otherwise null. "note": one short sentence for the user (e.g. what the closet lacks for this trip), or "".`

function outfitObj(shortIds) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'item_ids', 'reason'],
    properties: {
      name: { type: 'string' },
      item_ids: { type: 'array', items: { type: 'string', enum: shortIds } },
      reason: { type: 'string' },
    },
  }
}

function tripSchema(shortIds, dates, withGuidance) {
  const o = outfitObj(shortIds)
  const props = {
    days: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['date', 'name', 'item_ids', 'reason', 'evening'],
        properties: { date: { type: 'string', enum: dates.length ? dates : [''] }, ...o.properties, evening: { anyOf: [o, { type: 'null' }] } },
      },
    },
    note: { type: 'string' },
  }
  const required = ['days', 'note']
  if (withGuidance) {
    props.guidance = {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'pack', 'avoid'],
      properties: { summary: { type: 'string' }, pack: { type: 'array', items: { type: 'string' } }, avoid: { type: 'array', items: { type: 'string' } } },
    }
    required.unshift('guidance')
  }
  return { type: 'object', additionalProperties: false, required, properties: props }
}

function topsRule(ctx) {
  const { tops, daysCounted, repeatsAllowed, strictEvening, packed } = ctx
  const lines = []
  const where = packed ? "I'm packing" : 'the closet has'
  if (repeatsAllowed > 0) {
    lines.push(
      tops <= 1
        ? `Tops: ${where} only one top, so it is worn every day.`
        : `Tops: ${where} only ${tops} tops for ${daysCounted} days, so exactly ${repeatsAllowed} repeat(s) are needed. Use every top once before repeating any; when you must repeat, re-use the top worn LONGEST AGO, never on consecutive days.`
    )
  } else lines.push(`Tops: use a DIFFERENT top every day (${daysCounted} days, ${tops} tops). Never wear a top already used on a fixed day.`)
  lines.push(
    strictEvening
      ? 'Evening tops: either the same top as that day, or a top not worn on any other day or evening.'
      : 'Evening tops: any top is fine (the same as that day, or another one).'
  )
  return lines.join(' ')
}

function dayLines(params, ctx) {
  const targets = new Set(params.targets)
  const lines = []
  for (const d of params.days) {
    const f = params.fixed[d.date]
    if (!targets.has(d.date) && !f) continue
    const head = `${d.date} (${weekday(d.date)}) · ${d.city} · ${d.activity || 'no particular plan'} · ${weatherLine(d.weather)}`
    if (f) {
      const ids = (xs) => (xs || []).map((id) => ctx.short[id]).filter(Boolean).join(', ') || '(none)'
      lines.push(`${head} · FIXED (already chosen, do NOT plan): ${ids(f.itemIds)}${f.eveningItemIds && f.eveningItemIds.length ? `; evening: ${ids(f.eveningItemIds)}` : ''}`)
      continue
    }
    const keep = (params.keep[d.date] || []).map((id) => ctx.short[id]).filter(Boolean)
    lines.push(
      `${head}${isColdOrRainy(d.weather) && !ctx.noJacket ? ' · JACKET needed' : ''}${d.evening ? ' · EVENING outfit too' : ''}${keep.length ? ` · KEEP: ${keep.join(', ')}` : ''}`
    )
  }
  return lines
}

// ---------------------------------------------------------------- prepare / finish

async function prepare(session, rawParams) {
  const params = parseParams(rawParams)
  const ownerId = session.ownerId || session.user.id
  const rest = restClient(session)
  const [allItems, profiles] = await Promise.all([
    rest.get('wardrobe_items?select=id,image_path,category,subcategory,colors,pattern,formality,seasons,description&category=not.is.null'),
    rest.get('wardrobe_profile?select=profile_text,notes&limit=1'),
  ])
  // noJacket: the owner switched jackets off for this trip — outerwear is hidden from the model.
  // packIds: the owner picked what they're packing — everything else is hidden from the model.
  // Hidden items are dropped from keep (and from fixed, below: unknown ids), so no plan can contain them.
  const lower = (i) => String(i.id).toLowerCase()
  const closet = params.noJacket ? allItems.filter((i) => i.category !== 'outerwear') : allItems
  if (!closet.some((i) => i.category === 'top') || !closet.some((i) => i.category === 'bottom')) {
    throw new HttpError(422, 'Add at least one top and one bottom to your closet first.')
  }
  const pack = params.packIds ? new Set(params.packIds) : null
  const items = pack ? closet.filter((i) => pack.has(lower(i))) : closet
  if (pack && (!items.some((i) => i.category === 'top') || !items.some((i) => i.category === 'bottom'))) {
    throw new HttpError(422, 'Pick at least one top and one bottom to pack.')
  }
  const shown = new Set(items.map(lower))
  const hidden = new Set(allItems.map(lower).filter((id) => !shown.has(id)))
  for (const date of Object.keys(params.keep)) {
    params.keep[date] = params.keep[date].filter((id) => !hidden.has(id))
    if (!params.keep[date].length) delete params.keep[date]
  }
  const byId = new Map(items.map((i) => [String(i.id).toLowerCase(), i]))
  const real = (id) => (byId.get(id) ? byId.get(id).id : null)

  // keep: must exist (tagged) and fit the category limits; stored as real ids.
  const keep = {}
  for (const [date, ids] of Object.entries(params.keep)) {
    const list = ids.map(real)
    if (list.some((id) => !id)) throw new HttpError(422, "A piece you asked to keep isn't in your closet anymore (or isn't tagged yet).")
    const counts = {}
    for (const id of list) {
      const c = byId.get(String(id).toLowerCase()).category
      counts[c] = (counts[c] || 0) + 1
      if (counts[c] > (CAT_LIMIT[c] || 1)) throw new HttpError(400, `Too many ${c === 'accessory' ? 'accessories' : `${c} pieces`} to keep on ${date}.`)
    }
    keep[date] = list
  }
  // fixed: unknown ids dropped.
  const fixed = {}
  for (const [date, f] of Object.entries(params.fixed)) {
    fixed[date] = { itemIds: f.itemIds.map(real).filter(Boolean), eveningItemIds: f.eveningItemIds ? f.eveningItemIds.map(real).filter(Boolean) : null }
  }
  params.keep = keep
  params.fixed = fixed

  const short = {}
  const triples = items.map((it, idx) => {
    short[it.id] = `i${idx + 1}`
    return [`i${idx + 1}`, it.id, it.category]
  })
  const shortIds = triples.map((t) => t[0])
  const tops = items.filter((i) => i.category === 'top').length
  const targets = new Set(params.targets)
  const counted = params.days.filter((d) => targets.has(d.date) || fixed[d.date])
  const daysCounted = counted.length
  const eveningCount = counted.filter((d) => (fixed[d.date] ? fixed[d.date].eveningItemIds && fixed[d.date].eveningItemIds.length : d.evening)).length
  const dayInfo = {}
  for (const d of params.days) dayInfo[d.date] = { evening: targets.has(d.date) && d.evening, cold: isColdOrRainy(d.weather) }
  const packed = !!pack
  const ctx = {
    phase: 'plan',
    packed,
    items: triples,
    short,
    tops,
    daysCounted,
    repeatsAllowed: Math.max(0, daysCounted - tops),
    strictEvening: tops >= daysCounted + eveningCount,
    hasOuterwear: items.some((i) => i.category === 'outerwear'),
    noJacket: params.noJacket,
    dayInfo,
    keep,
    fixed,
    targets: params.targets,
    includeGuidance: params.includeGuidance,
  }

  const profile = profiles[0] || {}
  const first = params.days[0].date
  const last = params.days[params.days.length - 1].date
  const cities = [...new Set(params.days.map((d) => d.city))]
  const intro = [
    `Trip to ${params.country} (${cities.join(', ')}), ${first} to ${last}.`,
    params.targets.length ? `Plan ${params.targets.length} day(s): ${params.targets.join(', ')}.` : 'No days to plan this time (all fixed) — only the guidance.',
    packed ? 'Use ONLY the clothes I picked for this trip (the closet list below); plan each day from them.' : '',
    topsRule(ctx),
    params.noJacket
      ? 'No jackets on this trip (my choice): never include an "outerwear" item. On cool or rainy days choose warmer tops, long sleeves and closed shoes instead.'
      : ctx.hasOuterwear
        ? 'Days marked JACKET need one outerwear piece.'
        : packed
          ? 'I am not packing any outerwear: suggest warmer layers instead and say so in "note".'
          : 'The closet has no outerwear: suggest warmer layers instead and say so in "note".',
    `Days (date · city · activity · weather):\n${dayLines(params, ctx).join('\n')}`,
    params.includeGuidance
      ? `Guidance: "summary" — 2-3 sentences on what to wear in ${params.country} for these dates and plans (climate, culture, dress codes for the activities). "pack" — up to 8 short tips on what to bring from this closet (types/colours, not ids). "avoid" — up to 5 short things not to wear or bring. Mention clear gaps in the closet, without shopping links.`
      : '',
    profile.profile_text ? `About me: ${profile.profile_text}` : '',
    profile.notes ? `My notes: ${profile.notes}` : '',
    packed
      ? `Closet — only the clothes I'm packing (${items.length} items; each label is followed by its photo):`
      : `Closet (${items.length} items; each label is followed by its photo):`,
  ]
    .filter(Boolean)
    .join('\n\n')

  const own = items.filter((i) => i.image_path && String(i.image_path).startsWith(`${ownerId}/`))
  const urls = await storageClient(session).signUrls(own.map((i) => i.image_path), SIGN_TTL)
  const detail = imageDetail(items.length)
  const content = [{ type: 'input_text', text: intro }]
  for (const it of shuffle(items)) {
    content.push({ type: 'input_text', text: label(it, short[it.id], urls[it.image_path] ? '' : '(no photo)') })
    if (urls[it.image_path]) content.push({ type: 'input_image', image_url: urls[it.image_path], detail })
  }
  content.push({ type: 'input_text', text: 'Now return the trip plan as JSON.' })

  return {
    params,
    ctx,
    request: {
      instructions: INSTRUCTIONS,
      input: [{ role: 'user', content }],
      text: { format: { type: 'json_schema', name: 'trip_plan', strict: true, schema: tripSchema(shortIds, params.targets, params.includeGuidance) } },
      max_output_tokens: 32000,
    },
  }
}

function clean(s, max) {
  return typeof s === 'string' ? s.trim().slice(0, max) : ''
}

function cleanGuidance(g) {
  if (!isObj(g)) return null
  const list = (xs, n) => (Array.isArray(xs) ? xs : []).map((x) => clean(x, 160)).filter(Boolean).slice(0, n)
  const summary = clean(g.summary, 800)
  if (!summary) return null
  return { summary, pack: list(g.pack, 12), avoid: list(g.avoid, 8) }
}

/** Parsed model days → candidates with real ids (first entry per planned date only). */
function candidatesOf(parsed, ctx, dates) {
  const toReal = new Map((ctx.items || []).map(([sid, id]) => [sid, id]))
  const ids = (xs) => (Array.isArray(xs) ? xs : []).map((x) => toReal.get(String(x).trim()) || String(x))
  const want = new Set(dates)
  const seen = new Set()
  const out = []
  for (const d of (parsed && Array.isArray(parsed.days) ? parsed.days : [])) {
    if (!d || !want.has(d.date) || seen.has(d.date)) continue
    seen.add(d.date)
    out.push({
      date: d.date,
      name: d.name,
      item_ids: ids(d.item_ids),
      reason: d.reason,
      evening: isObj(d.evening) ? { name: d.evening.name, item_ids: ids(d.evening.item_ids), reason: d.evening.reason } : null,
    })
  }
  for (const date of dates) if (!seen.has(date)) out.push({ date, item_ids: [], name: '', reason: '', evening: null })
  return out
}

function fixedLocked(ctx) {
  return Object.entries(ctx.fixed || {}).map(([date, f]) => ({ date, itemIds: f.itemIds, eveningItemIds: f.eveningItemIds }))
}

/** Final result from per-date results ({ outfit, warning, evening, eveningWarning }). */
function assemble(job, ctx, results, guidance, note) {
  const params = job.params || {}
  const days = (ctx.targets || []).map((date) => {
    const r = results[date] || {}
    const day = r.outfit
      ? { date, item_ids: r.outfit.item_ids, name: r.outfit.name, reason: r.outfit.reason }
      : { date, item_ids: null, name: '', reason: '', message: FAILED_MSG }
    if (r.outfit && r.warning) day.warning = r.warning
    if (((ctx.dayInfo || {})[date] || {}).evening) {
      day.evening = r.evening ? { item_ids: r.evening.item_ids, name: r.evening.name, reason: r.evening.reason } : null
      if (!r.evening) day.eveningMessage = FAILED_EVENING_MSG
      else if (r.eveningWarning) day.eveningWarning = r.eveningWarning
    }
    return day
  })
  // Daytime top repeats over fixed + planned days.
  const cat = new Map((ctx.items || []).map(([, id, c]) => [id, c]))
  const seen = new Set()
  let topRepeats = 0
  fixedLocked(ctx)
    .map((l) => ({ date: l.date, ids: l.itemIds }))
    .concat(days.map((d) => ({ date: d.date, ids: d.item_ids })))
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .forEach((d) => {
      const t = topOfIds(cat, d.ids)
      if (!t) return
      if (seen.has(t)) topRepeats += 1
      seen.add(t)
    })
  return {
    country: params.country,
    generatedAt: new Date().toISOString(),
    guidance: ctx.includeGuidance ? guidance || null : null,
    days,
    topRepeats,
    topsAvailable: ctx.tops,
    daysCounted: ctx.daysCounted,
    notEnoughTops: ctx.daysCounted > ctx.tops,
    note: note || '',
  }
}

const isBad = (r) => r.problems.length > 0 || r.eveningProblems.length > 0

async function finish(session, job, parsed) {
  const ctx = job.ctx || {}
  if (ctx.phase === 'repair') return finishRepair(job, ctx, parsed)

  const guidance = cleanGuidance(parsed && parsed.guidance)
  const note = clean(parsed && parsed.note, 300)
  const { results, dayUse, repeats } = evaluate(ctx, fixedLocked(ctx), candidatesOf(parsed, ctx, ctx.targets || []))
  const repairDates = (ctx.targets || []).filter((d) => results[d] && isBad(results[d]))
  const fallback = assemble(job, ctx, results, guidance, note)
  if (!repairDates.length) return fallback

  // Accepted halves are locked; bad days (or only their evening) get ONE repair round, chained to this response.
  const accepted = {}
  for (const d of ctx.targets || []) {
    const r = results[d]
    accepted[d] = { outfit: r.outfit, warning: r.warning, evening: r.evening || null, eveningWarning: r.eveningWarning }
  }
  const lines = repairDates.map((date) => {
    const r = results[date]
    const bits = []
    if (r.problems.length) {
      const tops = allowedTops(ctx, dayUse, date, repeats).map((id) => ctx.short[id]).filter(Boolean)
      bits.push(`day outfit ${r.problems.join('; ')}.${tops.length ? ` Tops you may use: ${tops.join(', ')}.` : ''}`)
    } else bits.push('day outfit is fine — return it unchanged.')
    if (r.eveningProblems.length) bits.push(`Evening outfit ${r.eveningProblems.join('; ')}.`)
    return `${date}: ${bits.join(' ')}`
  })
  const msg = [
    'Some days broke the rules. Fix ONLY these days (same closet, same rules; all other days stay as they are):',
    ...lines,
    'Return JSON with "days" containing exactly these dates, and "note".',
  ].join('\n')
  return continueWith({
    request: {
      instructions: INSTRUCTIONS,
      input: [{ role: 'user', content: [{ type: 'input_text', text: msg }] }],
      text: { format: { type: 'json_schema', name: 'trip_repair', strict: true, schema: tripSchema(ctx.items.map((t) => t[0]), repairDates, false) } },
      max_output_tokens: 16000,
    },
    ctx: { ...ctx, phase: 'repair', repairDates, accepted, guidance, note },
    fallback,
  })
}

function finishRepair(job, ctx, parsed) {
  const accepted = ctx.accepted || {}
  const repairDates = ctx.repairDates || []
  const locked = fixedLocked(ctx).concat(
    Object.entries(accepted).map(([date, a]) => ({ date, itemIds: a.outfit ? a.outfit.item_ids : null, eveningItemIds: a.evening ? a.evening.item_ids : null }))
  )
  const candidates = candidatesOf(parsed, ctx, repairDates).map((c) => {
    const a = accepted[c.date] || {}
    return {
      ...c,
      dayLocked: !!a.outfit,
      lockedOutfit: a.outfit,
      lockedWarning: a.warning,
      eveningLocked: !!a.evening,
      lockedEvening: a.evening,
      lockedEveningWarning: a.eveningWarning,
    }
  })
  const { results } = evaluate(ctx, locked, candidates)
  const final = { ...accepted, ...results }
  const note = clean(parsed && parsed.note, 300) || ctx.note || ''
  return assemble(job, ctx, final, ctx.guidance, note)
}

module.exports = { prepare, finish, parseParams, evaluate, isColdOrRainy, INSTRUCTIONS, MAX_DAYS }
