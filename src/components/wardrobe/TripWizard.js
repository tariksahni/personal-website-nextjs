import { useEffect, useMemo, useState } from 'react'
import { addDays, cityLabel, daysBetween, flagEmoji, getTripWeather, searchCities, searchCountries } from 'Lib/wardrobe/weather'
import { ACTIVITIES, MAX_LEGS, MAX_TRIP_DAYS, applyWeather, buildDays, newTrip, saveTrip, sortLegs, validateLegs } from 'Lib/wardrobe/trips'
import { defaultPackIds, fmtDay, fmtRange, packSummary, plannedDates, unplannedDates } from 'Lib/wardrobe/tripPlan'
import { BTN_PRIMARY, BTN_SECONDARY, BTN_GHOST, CARD, INPUT, LABEL, Spinner, ErrorBanner, Notice } from './ui'
import { INPUT_STYLE, WeatherLine, Chip, Toggle } from './TripBits'
import PackPicker from './PackPicker'

const STEPS = ['country', 'name', 'cities', 'weather', 'days', 'pack']
const STEP_TITLE = {
  country: 'Where are you going?',
  name: 'Name your trip',
  cities: 'Cities and dates',
  weather: 'Expected weather',
  days: 'Plan each day',
  pack: "Pick what you're packing",
}

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x))

let legSeq = 0
const legKey = () => {
  legSeq += 1
  return `leg-${Date.now()}-${legSeq}`
}

const legsSignature = (legs) => sortLegs(legs).map((l) => `${l.lat},${l.lon},${l.from},${l.to}`).join('|')

/**
 * New / edit trip, step by step: country → name → cities + dates → weather preview → day setup → pick the clothes
 * to pack → save. initialTrip: edit an existing trip (days with the same date + city keep their outfits).
 * onDone(savedTrip, { plan, packChanged }) — plan: true when the owner tapped "Plan my outfits" (the trip is saved
 * first); packChanged: an edited trip with planned days got different picks (TripView offers a re-plan).
 */
export default function TripWizard({ initialTrip, items = [], urls = {}, closetReady, onCancel, onDone }) {
  const editing = !!initialTrip
  const [step, setStep] = useState(editing ? 'cities' : 'country')
  const [country, setCountry] = useState(editing ? { code: initialTrip.countryCode, name: initialTrip.country } : null)
  const [countryQuery, setCountryQuery] = useState('')
  const [name, setName] = useState(editing ? initialTrip.name : '')
  const [nameTouched, setNameTouched] = useState(editing)
  const [legs, setLegs] = useState(() => (editing ? sortLegs(initialTrip.legs).map((l) => ({ ...l, key: legKey() })) : []))
  const [adding, setAdding] = useState(!editing)
  const [cityQuery, setCityQuery] = useState('')
  const [cityResults, setCityResults] = useState([])
  const [cityLoading, setCityLoading] = useState(false)
  const [cityError, setCityError] = useState(null)
  const [days, setDays] = useState(editing ? initialTrip.days : null)
  const [noJacket, setNoJacket] = useState(editing ? !!initialTrip.noJacket : false)
  const [packIds, setPackIds] = useState(null) // set when the pack step is first opened
  const [weather, setWeather] = useState({ loading: false, failed: [], signature: null, fetchedAt: null, changedDates: [] })
  const [saving, setSaving] = useState(null) // 'plan' | 'save'
  const [error, setError] = useState(null)

  const countryResults = useMemo(() => (countryQuery.trim() ? searchCountries(countryQuery, 8) : []), [countryQuery])
  const legsError = legs.length ? validateLegs(legs) : null
  const sorted = useMemo(() => sortLegs(legs), [legs])
  const totalDays = !legsError && sorted.length ? daysBetween(sorted[0].from, sorted[sorted.length - 1].to) + 1 : 0

  // City search (debounced) within the chosen country.
  useEffect(() => {
    const q = cityQuery.trim()
    if (q.length < 2 || !country) {
      setCityResults([])
      setCityError(null)
      setCityLoading(false)
      return undefined
    }
    let cancelled = false
    setCityLoading(true)
    const t = setTimeout(() => {
      searchCities(q, country.code)
        .then((r) => {
          if (cancelled) return
          setCityResults(r)
          setCityError(null)
        })
        .catch((e) => {
          if (!cancelled) setCityError(e.message)
        })
        .finally(() => {
          if (!cancelled) setCityLoading(false)
        })
    }, 350)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [cityQuery, country])

  const chooseCountry = (c) => {
    if (country && country.code !== c.code && legs.length) {
      setLegs([])
      setDays(null)
      setAdding(true)
    }
    setCountry(c)
    setCountryQuery('')
    if (!nameTouched) setName(`${c.name} trip`)
  }

  const addCity = (c) => {
    const last = sorted[sorted.length - 1]
    const from = last && last.to ? addDays(last.to, 1) : ''
    const to = from ? addDays(from, 2) : ''
    setLegs((ls) => [...ls, { key: legKey(), city: c.name, admin1: c.admin1 || '', lat: c.lat, lon: c.lon, from, to }])
    setCityQuery('')
    setCityResults([])
    setAdding(false)
  }

  const patchLeg = (key, patch) =>
    setLegs((ls) =>
      ls.map((l) => {
        if (l.key !== key) return l
        const next = { ...l, ...patch }
        if (patch.from && (!next.to || next.to < patch.from)) next.to = patch.from
        return next
      })
    )
  const removeLeg = (key) => setLegs((ls) => ls.filter((l) => l.key !== key))

  // Weather step: (re)build days and fetch weather when the cities/dates changed.
  const loadWeather = (force = false) => {
    const sig = legsSignature(legs)
    if (!force && weather.signature === sig && days) return
    let built
    try {
      built = buildDays(sorted, days || (editing ? initialTrip.days : []))
    } catch (e) {
      setError(e.message)
      return
    }
    setDays(built)
    setWeather((w) => ({ ...w, loading: true, failed: [] }))
    getTripWeather(sorted)
      .then(({ byDate, failed }) => {
        const now = new Date()
        const res = applyWeather({ days: built }, byDate, now)
        setDays(res.trip.days)
        setWeather({ loading: false, failed, signature: sig, fetchedAt: now.toISOString(), changedDates: res.changedDates })
      })
      .catch(() => setWeather({ loading: false, failed: sorted.map((l, index) => ({ index, error: 'Weather unavailable.' })), signature: sig, fetchedAt: null, changedDates: [] }))
  }

  const go = (to) => {
    setError(null)
    if (to === 'weather') loadWeather()
    setStep(to)
    if (typeof window !== 'undefined') window.scrollTo(0, 0)
  }
  const idx = STEPS.indexOf(step)
  const back = () => (idx === 0 ? onCancel() : go(STEPS[idx - 1]))

  const canNext = {
    country: !!country,
    name: !!name.trim(),
    cities: legs.length > 0 && !legsError,
    weather: !weather.loading && !!days,
    days: !!days,
  }[step]
  // First visit to the pack step: start from the trip's picks once the closet has loaded (an empty closet list
  // would otherwise drop every pick).
  useEffect(() => {
    if (step === 'pack' && packIds === null && closetReady) setPackIds(editing ? defaultPackIds(initialTrip, items) : [])
  }, [step, packIds, closetReady, editing, initialTrip, items])

  const pack = packSummary(packIds || [], items, { days: days ? days.length : 0, noJacket })
  const packBlocked = closetReady && !!pack.problem

  const patchDay = (date, patch) => setDays((ds) => ds.map((d) => (d.date === date ? { ...d, ...patch } : d)))

  const toPlan = days ? (editing ? unplannedDates({ days }) : days.map((d) => d.date)) : []

  const save = async (plan) => {
    setSaving(plan ? 'plan' : 'save')
    setError(null)
    try {
      const base = newTrip({ name, country: country.name, countryCode: country.code, legs: sorted })
      // Picks are saved only when the closet can be planned from (else an edited trip keeps its old picks).
      const picks = closetReady && packIds && packIds.length ? packIds : editing ? initialTrip.packIds : undefined
      let trip
      if (editing) {
        const countryChanged = (initialTrip.countryCode || '') !== base.countryCode
        trip = {
          ...initialTrip,
          name: base.name,
          country: base.country,
          countryCode: base.countryCode,
          legs: base.legs,
          days,
          noJacket,
          packIds: picks,
          guidance: countryChanged ? null : initialTrip.guidance,
          weatherFetchedAt: weather.fetchedAt || initialTrip.weatherFetchedAt || null,
          pendingReplan: weather.changedDates.length ? weather.changedDates : null,
        }
      } else {
        trip = { ...base, days, noJacket, packIds: picks, weatherFetchedAt: weather.fetchedAt }
      }
      if (!trip.packIds) delete trip.packIds
      const packChanged = editing && plannedDates(trip).length > 0 && !!picks && !sameSet(picks, defaultPackIds(initialTrip, items))
      const saved = await saveTrip(trip)
      onDone(saved, { plan, packChanged })
    } catch (e) {
      setError(e.message)
      setSaving(null)
    }
  }

  return (
    <div className="tw-space-y-5">
      <div>
        <div className="tw-flex tw-items-center tw-justify-between">
          <button type="button" onClick={back} disabled={!!saving} className={`${BTN_GHOST} -tw-ml-3 tw-px-3`}>
            ← {idx === 0 ? 'Cancel' : 'Back'}
          </button>
          {idx > 0 && (
            <button type="button" onClick={onCancel} disabled={!!saving} className={`${BTN_GHOST} -tw-mr-3 tw-px-3`}>
              Cancel
            </button>
          )}
        </div>
        <p className="tw-mt-1 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">
          {editing ? 'Edit trip' : 'New trip'} · Step {idx + 1} of {STEPS.length}
        </p>
        <h2 className="tw-m-0 tw-mt-1 tw-font-serif tw-text-[28px] tw-font-normal tw-leading-tight tw-text-stone-900">{STEP_TITLE[step]}</h2>
        <div className="tw-mt-3 tw-flex tw-gap-1" aria-hidden>
          {STEPS.map((s, i) => (
            <span key={s} className={`tw-h-1 tw-flex-1 tw-rounded-full ${i <= idx ? 'tw-bg-stone-900' : 'tw-bg-stone-200'}`} />
          ))}
        </div>
      </div>

      {step === 'country' && (
        <div className="tw-space-y-3">
          {country && (
            <div className={`${CARD} tw-flex tw-items-center tw-gap-3 tw-px-4 tw-py-3`}>
              <span aria-hidden className="tw-text-2xl">{flagEmoji(country.code)}</span>
              <span className="tw-flex-1 tw-font-serif tw-text-lg">{country.name}</span>
              <span className="tw-text-sm tw-text-emerald-700">✓ Selected</span>
            </div>
          )}
          <div>
            <label htmlFor="wd-trip-country" className={LABEL}>
              {country ? 'Change country' : 'Country'}
            </label>
            <input
              id="wd-trip-country"
              value={countryQuery}
              onChange={(e) => setCountryQuery(e.target.value)}
              placeholder="e.g. Japan"
              autoComplete="off"
              autoFocus={!country}
              className={INPUT}
              style={INPUT_STYLE}
            />
          </div>
          {countryQuery.trim() && (
            <ul className={`${CARD} tw-m-0 tw-list-none tw-overflow-hidden tw-p-0`}>
              {countryResults.length === 0 && <li className="tw-px-4 tw-py-3 tw-text-sm tw-text-stone-500">No country matches “{countryQuery.trim()}”.</li>}
              {countryResults.map((c) => (
                <li key={c.code} className="tw-border-0 tw-border-b tw-border-solid tw-border-stone-100 last:tw-border-b-0">
                  <button
                    type="button"
                    onClick={() => chooseCountry(c)}
                    className="tw-flex tw-w-full tw-min-h-[48px] tw-items-center tw-gap-3 tw-m-0 tw-px-4 tw-border-0 tw-bg-white active:tw-bg-stone-100 focus:tw-border-0 tw-text-left tw-text-[15px] tw-text-stone-900 tw-cursor-pointer"
                  >
                    <span aria-hidden className="tw-text-xl">{flagEmoji(c.code)}</span>
                    {c.name}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {step === 'name' && (
        <div>
          <label htmlFor="wd-trip-name" className={LABEL}>
            Trip name
          </label>
          <input
            id="wd-trip-name"
            value={name}
            maxLength={80}
            onChange={(e) => {
              setName(e.target.value)
              setNameTouched(true)
            }}
            placeholder={country ? `${country.name} trip` : 'My trip'}
            className={INPUT}
            style={INPUT_STYLE}
          />
        </div>
      )}

      {step === 'cities' && (
        <div className="tw-space-y-3">
          <p className="tw-m-0 tw-text-sm tw-leading-relaxed tw-text-stone-500">
            Add each city in {country ? country.name : 'the country'} with the days you&apos;ll be there. Days must follow on from each other — up to {MAX_TRIP_DAYS} days and {MAX_LEGS} cities.
          </p>
          {sorted.map((l, i) => (
            <div key={l.key} className={`${CARD} tw-p-4 tw-space-y-3`}>
              <div className="tw-flex tw-items-start tw-gap-3">
                <span className="tw-flex tw-h-7 tw-w-7 tw-shrink-0 tw-items-center tw-justify-center tw-rounded-full tw-bg-stone-900 tw-text-xs tw-font-semibold tw-text-white">{i + 1}</span>
                <div className="tw-min-w-0 tw-flex-1">
                  <p className="tw-m-0 tw-font-serif tw-text-lg tw-leading-tight">{l.city}</p>
                  {l.admin1 && l.admin1 !== l.city && <p className="tw-m-0 tw-text-xs tw-text-stone-500">{l.admin1}</p>}
                </div>
                <button type="button" onClick={() => removeLeg(l.key)} className={`${BTN_GHOST} tw-min-h-[36px] tw-px-2.5 tw-text-sm`}>
                  Remove
                </button>
              </div>
              <div className="tw-grid tw-grid-cols-2 tw-gap-3">
                <div>
                  <label htmlFor={`${l.key}-from`} className={LABEL}>
                    From
                  </label>
                  <input id={`${l.key}-from`} type="date" value={l.from || ''} onChange={(e) => patchLeg(l.key, { from: e.target.value })} className={`${INPUT} tw-min-h-[48px]`} style={INPUT_STYLE} />
                </div>
                <div>
                  <label htmlFor={`${l.key}-to`} className={LABEL}>
                    To
                  </label>
                  <input id={`${l.key}-to`} type="date" value={l.to || ''} min={l.from || undefined} onChange={(e) => patchLeg(l.key, { to: e.target.value })} className={`${INPUT} tw-min-h-[48px]`} style={INPUT_STYLE} />
                </div>
              </div>
              {l.from && l.to && l.to >= l.from && (
                <p className="tw-m-0 tw-text-xs tw-text-stone-500">
                  {fmtRange(l.from, l.to)} · {daysBetween(l.from, l.to) + 1} day{l.to === l.from ? '' : 's'}
                </p>
              )}
            </div>
          ))}

          {adding || legs.length === 0 ? (
            <div className={`${CARD} tw-p-4 tw-space-y-3`}>
              <label htmlFor="wd-trip-city" className={LABEL}>
                {legs.length ? 'Next city' : 'First city'}
              </label>
              <input
                id="wd-trip-city"
                value={cityQuery}
                onChange={(e) => setCityQuery(e.target.value)}
                placeholder="Search a city, e.g. Tokyo"
                autoComplete="off"
                className={INPUT}
                style={INPUT_STYLE}
              />
              {cityLoading && (
                <div className="tw-flex tw-items-center tw-gap-2 tw-text-sm tw-text-stone-500">
                  <Spinner className="tw-w-4 tw-h-4" /> Searching…
                </div>
              )}
              {cityError && <ErrorBanner message={cityError} />}
              {!cityLoading && !cityError && cityQuery.trim().length >= 2 && cityResults.length === 0 && (
                <p className="tw-m-0 tw-text-sm tw-text-stone-500">No places found in {country && country.name}. Try another spelling.</p>
              )}
              {cityResults.length > 0 && (
                <ul className="tw-m-0 tw-list-none tw-overflow-hidden tw-rounded-xl tw-border tw-border-solid tw-border-stone-200 tw-p-0">
                  {cityResults.map((c) => (
                    <li key={`${c.lat},${c.lon}`} className="tw-border-0 tw-border-b tw-border-solid tw-border-stone-100 last:tw-border-b-0">
                      <button
                        type="button"
                        onClick={() => addCity(c)}
                        disabled={legs.length >= MAX_LEGS}
                        className="tw-flex tw-w-full tw-min-h-[48px] tw-flex-col tw-items-start tw-justify-center tw-m-0 tw-px-4 tw-py-2 tw-border-0 tw-bg-white active:tw-bg-stone-100 focus:tw-border-0 tw-text-left tw-cursor-pointer disabled:tw-opacity-50"
                      >
                        <span className="tw-text-[15px] tw-text-stone-900">{cityLabel(c)}</span>
                        <span className="tw-text-xs tw-text-stone-500">{c.country}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {legs.length > 0 && (
                <button type="button" onClick={() => setAdding(false)} className={`${BTN_GHOST} tw-w-full`}>
                  Cancel
                </button>
              )}
            </div>
          ) : (
            legs.length < MAX_LEGS && (
              <button type="button" onClick={() => setAdding(true)} className={`${BTN_SECONDARY} tw-w-full`}>
                + Add another city
              </button>
            )
          )}

          {legsError ? <Notice>{legsError}</Notice> : totalDays > 0 && <p className="tw-m-0 tw-text-sm tw-text-emerald-700">✓ {totalDays} day{totalDays === 1 ? '' : 's'} · {legs.length} cit{legs.length === 1 ? 'y' : 'ies'}</p>}
        </div>
      )}

      {step === 'weather' && (
        <div className="tw-space-y-3">
          {weather.loading || !days ? (
            <div className="tw-flex tw-items-center tw-gap-3 tw-py-6 tw-text-sm tw-text-stone-600">
              <Spinner /> Getting the weather…
            </div>
          ) : (
            <>
              <p className="tw-m-0 tw-text-sm tw-leading-relaxed tw-text-stone-500">
                <b className="tw-font-semibold tw-text-stone-700">Forecast</b> = real forecast (up to 16 days ahead). <b className="tw-font-semibold tw-text-stone-700">Typical</b> = average of the last 3 years for those dates; it switches to the forecast when the trip gets close.
              </p>
              {weather.failed.length > 0 && (
                <ErrorBanner
                  message={`Couldn't get the weather for ${weather.failed.map((f) => (sorted[f.index] ? sorted[f.index].city : 'a city')).join(', ')}. You can still plan the trip.`}
                  onRetry={() => loadWeather(true)}
                />
              )}
              <ul className={`${CARD} tw-m-0 tw-list-none tw-p-0`}>
                {days.map((d) => (
                  <li key={d.date} className="tw-flex tw-flex-col tw-gap-1 tw-border-0 tw-border-b tw-border-solid tw-border-stone-100 tw-px-4 tw-py-3 last:tw-border-b-0">
                    <span className="tw-text-sm tw-font-medium tw-text-stone-900">
                      {fmtDay(d.date)} <span className="tw-font-normal tw-text-stone-500">· {d.city}</span>
                    </span>
                    <WeatherLine weather={d.weather} />
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}

      {step === 'days' && days && (
        <div className="tw-space-y-3">
          <p className="tw-m-0 tw-text-sm tw-leading-relaxed tw-text-stone-500">What are you doing each day? Turn on “Evening outfit” for days you want a second look for the evening.</p>
          <div className={`${CARD} tw-p-4`}>
            <Toggle on={!noJacket} onChange={(v) => setNoJacket(!v)} label="Include jackets" />
            <p className="tw-m-0 tw-mt-1 tw-text-xs tw-text-stone-500">Off: no jackets on any day — warmer tops on cool days instead.</p>
          </div>
          {days.map((d, i) => (
            <div key={d.date} className={`${CARD} tw-p-4 tw-space-y-3`}>
              <div>
                <p className="tw-m-0 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">Day {i + 1}</p>
                <p className="tw-m-0 tw-font-serif tw-text-lg tw-leading-tight">
                  {fmtDay(d.date)} <span className="tw-text-stone-500">· {d.city}</span>
                </p>
                <WeatherLine weather={d.weather} className="tw-mt-1" />
              </div>
              <div className="tw-flex tw-flex-wrap tw-gap-2">
                {ACTIVITIES.map((a) => (
                  <Chip key={a} on={d.activity === a} onClick={() => patchDay(d.date, { activity: a })}>
                    {a}
                  </Chip>
                ))}
              </div>
              <Toggle on={!!d.evening} onChange={(v) => patchDay(d.date, { evening: v })} label="Evening outfit" />
              {editing && d.outfit && <p className="tw-m-0 tw-text-xs tw-text-stone-500">Keeps its planned outfit — change it from the trip.</p>}
            </div>
          ))}
        </div>
      )}

      {step === 'pack' && days && (
        <div className="tw-space-y-3">
          <p className="tw-m-0 tw-text-sm tw-leading-relaxed tw-text-stone-500">
            Tap the clothes you&apos;re taking. Your stylist plans each day using only these.
            {editing ? ' Planned days keep their outfits — re-plan from the trip to use new picks.' : ''}
          </p>
          {closetReady && <PackPicker items={items} urls={urls} selected={packIds || []} onChange={setPackIds} days={days.length} noJacket={noJacket} />}
        </div>
      )}

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      {step !== 'pack' ? (
        <button type="button" onClick={() => go(STEPS[idx + 1])} disabled={!canNext} className={`${BTN_PRIMARY} tw-w-full`}>
          Next
        </button>
      ) : (
        <div className="tw-space-y-2">
          {packBlocked && <p className="tw-m-0 tw-text-center tw-text-sm tw-text-rose-700">{pack.problem}</p>}
          {!closetReady && <Notice>Outfit planning needs at least one tagged top and one tagged bottom in your closet. You can save the trip now and plan later.</Notice>}
          {closetReady && toPlan.length > 0 && (
            <button type="button" onClick={() => save(true)} disabled={!!saving || packBlocked} className={`${BTN_PRIMARY} tw-w-full`}>
              {saving === 'plan' ? <Spinner light className="tw-w-4 tw-h-4" /> : <span aria-hidden>✦</span>}
              {saving === 'plan' ? 'Saving…' : editing ? `Save & plan ${toPlan.length} new day${toPlan.length === 1 ? '' : 's'}` : 'Plan my outfits'}
            </button>
          )}
          <button
            type="button"
            onClick={() => save(false)}
            disabled={!!saving || packBlocked}
            className={`${closetReady && toPlan.length > 0 ? BTN_SECONDARY : BTN_PRIMARY} tw-w-full`}
          >
            {saving === 'save' ? <Spinner className="tw-w-4 tw-h-4" /> : null}
            {saving === 'save' ? 'Saving…' : closetReady && toPlan.length > 0 ? 'Save without outfits' : 'Save trip'}
          </button>
        </div>
      )}
    </div>
  )
}
