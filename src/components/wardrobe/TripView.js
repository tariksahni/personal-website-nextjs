import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { runJob, pollJob, rememberJob, forgetJob, recallJob } from 'Lib/wardrobe/jobs'
import { cityLabel, flagEmoji, getTripWeather } from 'Lib/wardrobe/weather'
import { applyWeather, deleteTrip, needsWeatherRefresh, packingList, saveTrip } from 'Lib/wardrobe/trips'
import {
  TRIP_JOB_TIMEOUT_MS,
  addPackIds,
  applyTripResult,
  buildTripJobParams,
  daysOutsidePicks,
  defaultPackIds,
  hasPicks,
  packSummary,
  fmtDay,
  fmtMonths,
  fmtRange,
  plannedDatesOf,
  stripJackets,
  tempRange,
  topRepeatInfo,
  unplannedDates,
} from 'Lib/wardrobe/tripPlan'
import OutfitCard from './OutfitCard'
import TryOnSheet from './TryOnSheet'
import TripDayEditor from './TripDayEditor'
import PackPicker from './PackPicker'
import { usePreviewPhoto, PhotoSwitch } from './PreviewPhoto'
import { WeatherLine, Toggle, Sheet } from './TripBits'
import { BTN_PRIMARY, BTN_SECONDARY, BTN_GHOST, BTN_DANGER, CARD, Spinner, ErrorBanner, Notice, SectionTitle, StylistWorking, CATEGORY_LABEL } from './ui'

const GROUP_LABEL = { ...CATEGORY_LABEL, accessory: 'Extras', other: 'Other' }

/** Renders children(visible) — visible turns true once the box comes near the screen (and stays true). */
function WhenVisible({ children }) {
  const ref = useRef(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (visible) return undefined
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return undefined
    }
    const el = ref.current
    if (!el) return undefined
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setVisible(true)
      },
      { rootMargin: '300px 0px' }
    )
    obs.observe(el)
    return () => obs.disconnect()
  }, [visible])
  return <div ref={ref}>{children(visible)}</div>
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const PACK_COUNT_LABEL = [
  ['top', 'top', 'tops'],
  ['bottom', 'bottom', 'bottoms'],
  ['outerwear', 'jacket', 'jackets'],
  ['shoes', 'shoes', 'shoes'],
  ['accessory', 'extra', 'extras'],
]

/**
 * One saved trip: header, guidance, weather refresh, day-by-day outfits (with pictures), packing list.
 * autoPlan: run the AI plan right away (coming from the wizard's "Plan my outfits"; the trip is already saved).
 * offerReplan: the picks were just changed in the wizard — offer "Re-plan with these clothes".
 */
export default function TripView({ initialTrip, autoPlan, offerReplan, items, itemsById, urls, itemsLoading, closetReady, onBack, onEdit, onDeleted, onGoToMe }) {
  const [trip, setTrip] = useState(initialTrip)
  const tripRef = useRef(initialTrip)
  const saveQueue = useRef(Promise.resolve())
  const mounted = useRef(true)
  const [saveError, setSaveError] = useState(null)
  const [job, setJob] = useState(null) // { since, count }
  const [jobError, setJobError] = useState(null) // { message, opts }
  const [weatherState, setWeatherState] = useState({ checking: false, error: null })
  const [editDate, setEditDate] = useState(null)
  const [tryOn, setTryOn] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const [packDraft, setPackDraft] = useState(null) // picker sheet open: the ids being picked
  const [packOffer, setPackOffer] = useState(!!offerReplan) // picks changed → offer a re-plan
  const { ownerPhotos, previewPhoto, choosePhotoPref, looksVersion, bumpLooks } = usePreviewPhoto()
  const jobSlot = `trip.${initialTrip.id}`

  useEffect(
    () => () => {
      mounted.current = false
    },
    []
  )

  /** Shows `next` now and saves it (saves run one after another; each writes the latest trip). */
  const persist = useCallback((next) => {
    tripRef.current = next
    setTrip(next)
    const p = saveQueue.current
      .then(() => saveTrip(tripRef.current))
      .then((saved) => {
        tripRef.current = { ...tripRef.current, createdAt: saved.createdAt, updatedAt: saved.updatedAt }
        if (mounted.current) setSaveError(null)
      })
    saveQueue.current = p.catch((e) => {
      if (mounted.current) setSaveError(`Couldn't save the trip: ${e.message}`)
    })
    return p
  }, [])

  const finishJob = useCallback(
    async (promise, opts) => {
      try {
        const result = await promise
        if (!mounted.current || !result) return
        forgetJob(jobSlot)
        await persist(applyTripResult(tripRef.current, result)).catch(() => {})
      } catch (e) {
        forgetJob(jobSlot)
        if (mounted.current) setJobError({ message: e.message, opts })
      } finally {
        if (mounted.current) setJob(null)
      }
    },
    [jobSlot, persist]
  )

  /** Runs the trip job. opts: { onlyDates?, includeGuidance? } (see buildTripJobParams). */
  const runPlan = useCallback(
    (opts = {}) => {
      const params = buildTripJobParams(tripRef.current, opts)
      const count = plannedDatesOf(params).length
      if (!count && params.includeGuidance === false) return
      setJobError(null)
      setJob({ since: Date.now(), count })
      finishJob(
        runJob('trip', params, {
          timeoutMs: TRIP_JOB_TIMEOUT_MS,
          onStart: (jobId) => rememberJob(jobSlot, jobId, { count }),
          isCancelled: () => !mounted.current,
        }),
        opts
      )
    },
    [finishJob, jobSlot]
  )

  /** Plans the days without an outfit: the whole trip when nothing is planned yet. */
  const planUnplanned = useCallback(() => {
    const t = tripRef.current
    const un = unplannedDates(t)
    if (un.length === t.days.length) runPlan({})
    else if (un.length) runPlan({ onlyDates: un, includeGuidance: !t.guidance })
  }, [runPlan])

  // On open: resume a job still running for this trip (tab reload), or start the plan (from the wizard).
  useEffect(() => {
    const saved = recallJob(jobSlot)
    if (saved) {
      setJob({ since: saved.at, count: (saved.meta && saved.meta.count) || 0 })
      finishJob(pollJob(saved.jobId, { timeoutMs: TRIP_JOB_TIMEOUT_MS, isCancelled: () => !mounted.current }), {})
    } else if (autoPlan && closetReady) {
      planUnplanned()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // On open: refresh the weather when a "typical" day came within forecast range (outfits are not changed).
  useEffect(() => {
    if (!needsWeatherRefresh(tripRef.current)) return
    setWeatherState({ checking: true, error: null })
    getTripWeather(tripRef.current.legs)
      .then(({ byDate, failed }) => {
        if (!mounted.current) return
        const cur = tripRef.current
        const { trip: next, changedDates } = applyWeather(cur, byDate)
        const pending = Array.from(new Set((cur.pendingReplan || []).concat(changedDates))).sort()
        persist({ ...next, pendingReplan: pending.length ? pending : null }).catch(() => {})
        setWeatherState({ checking: false, error: failed.length ? 'Some weather could not be updated.' : null })
      })
      .catch((e) => {
        if (mounted.current) setWeatherState({ checking: false, error: e.message })
      })
  }, [persist])

  const saveDay = async (day) => {
    const cur = tripRef.current
    const pending = (cur.pendingReplan || []).filter((d) => d !== day.date)
    // A piece chosen from the whole closet joins what I'm packing.
    const dayIds = [day.outfit, day.eveningOutfit].flatMap((o) => (o && o.itemIds) || [])
    const packIds = addPackIds(cur.packIds, dayIds)
    await persist({
      ...cur,
      ...(packIds ? { packIds } : {}),
      days: cur.days.map((d) => (d.date === day.date ? day : d)),
      pendingReplan: pending.length ? pending : null,
    })
    setEditDate(null)
  }

  const togglePacked = (id) => {
    const cur = tripRef.current
    const packed = { ...(cur.packed || {}) }
    if (packed[id]) delete packed[id]
    else packed[id] = true
    persist({ ...cur, packed }).catch(() => {})
  }

  const dismissReplan = () => persist({ ...tripRef.current, pendingReplan: null }).catch(() => {})

  const replanAll = () => {
    const msg = hasPicks(tripRef.current)
      ? 'Re-plan the whole trip with the clothes you picked? Days you edited yourself are kept if all their clothes are still picked; every other outfit is replaced.'
      : 'Re-plan the whole trip? Days you edited yourself are kept; every other outfit is replaced.'
    if (!window.confirm(msg)) return
    setPackOffer(false)
    runPlan({})
  }

  const openPacking = () => setPackDraft(defaultPackIds(tripRef.current, items))

  /** Saves the picks; outfits are not changed (a re-plan is offered when days are planned). */
  const savePacking = () => {
    const cur = tripRef.current
    persist({ ...cur, packIds: packDraft }).catch(() => {})
    setPackDraft(null)
    if (cur.days.some((d) => d.outfit && d.outfit.itemIds && d.outfit.itemIds.length)) setPackOffer(true)
  }

  const remove = async () => {
    if (!window.confirm(`Delete “${trip.name}”? This can't be undone.`)) return
    setDeleting(true)
    try {
      await deleteTrip(trip.id)
      onDeleted(trip.id)
    } catch (e) {
      setSaveError(e.message)
      setDeleting(false)
    }
  }

  const days = trip.days || []
  const legs = trip.legs || []
  const first = days[0] && days[0].date
  const last = days.length ? days[days.length - 1].date : null
  const unplanned = unplannedDates(trip)
  const planned = days.length - unplanned.length
  const repeatInfo = useMemo(() => topRepeatInfo(trip, items), [trip, items])
  const packing = useMemo(() => packingList(trip, items), [trip, items])
  const picks = useMemo(() => (hasPicks(trip) ? defaultPackIds(trip, items) : []), [trip, items])
  const pickSummary = packSummary(picks, items, { days: days.length, noJacket: !!trip.noJacket })
  const draftSummary = packDraft ? packSummary(packDraft, items, { days: days.length, noJacket: !!trip.noJacket }) : null
  const outside = daysOutsidePicks(trip)
  const pickThumbs = items.filter((it) => picks.includes(it.id) && !(trip.noJacket && it.category === 'outerwear'))
  const replanDates = (trip.pendingReplan || []).filter((date) => days.some((d) => d.date === date && (d.outfit || d.eveningOutfit)))
  const busy = !!job

  const card = (outfit, label) =>
    itemsLoading && !items.length ? (
      <div className="tw-flex tw-justify-center tw-py-6">
        <Spinner />
      </div>
    ) : (
      <WhenVisible>
        {(visible) => (
          <OutfitCard
            outfit={{ item_ids: outfit.itemIds, name: outfit.name || label, reason: outfit.reason }}
            itemsById={itemsById}
            urls={urls}
            onTryOn={(itemIds, photo) => setTryOn({ outfit: { name: outfit.name || label }, itemIds, photo })}
            previewPhoto={visible ? previewPhoto : undefined}
            previewRefresh={looksVersion}
          />
        )}
      </WhenVisible>
    )

  return (
    <div className="tw-space-y-6">
      <div>
        <button type="button" onClick={onBack} className={`${BTN_GHOST} -tw-ml-3 tw-px-3`}>
          ← Trips
        </button>
        <p className="tw-mt-1 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">
          <span aria-hidden>{flagEmoji(trip.countryCode)}</span> {trip.country} · {fmtRange(first, last)} · {plural(days.length, 'day')}
        </p>
        <h2 className="tw-m-0 tw-mt-1 tw-font-serif tw-text-[28px] tw-font-normal tw-leading-tight tw-text-stone-900">{trip.name}</h2>
        <p className="tw-m-0 tw-mt-1 tw-text-sm tw-text-stone-600">
          {legs.map((l) => cityLabel(l)).join(' → ')}
          {tempRange(days) ? ` · ${tempRange(days)}` : ''}
        </p>
        <div className="tw-mt-3 tw-flex tw-gap-2">
          <button type="button" onClick={() => onEdit(tripRef.current)} disabled={busy} className={`${BTN_SECONDARY} tw-flex-1`}>
            Edit trip
          </button>
          {closetReady && planned > 0 && (
            <button type="button" onClick={replanAll} disabled={busy} className={`${BTN_SECONDARY} tw-flex-1`}>
              ↻ Re-plan
            </button>
          )}
        </div>
      </div>

      <ErrorBanner message={saveError} onDismiss={() => setSaveError(null)} />

      {weatherState.checking && (
        <div className="tw-flex tw-items-center tw-gap-2 tw-text-sm tw-text-stone-500">
          <Spinner className="tw-w-4 tw-h-4" /> Updating the weather…
        </div>
      )}
      {weatherState.error && <ErrorBanner message={weatherState.error} onDismiss={() => setWeatherState({ checking: false, error: null })} />}
      {replanDates.length > 0 && !busy && (
        <div className="tw-rounded-xl tw-border tw-border-solid tw-border-sky-200 tw-bg-sky-50 tw-px-4 tw-py-3 tw-space-y-3">
          <p className="tw-m-0 tw-text-sm tw-leading-snug tw-text-sky-900">
            The weather has changed for {plural(replanDates.length, 'planned day')} ({replanDates.map(fmtDay).join(', ')}). Your outfits weren&apos;t changed.
          </p>
          <div className="tw-flex tw-gap-2">
            {closetReady && (
              <button type="button" onClick={() => runPlan({ onlyDates: replanDates })} className={`${BTN_PRIMARY} tw-flex-1 tw-min-h-[40px] tw-text-sm`}>
                Re-plan changed days
              </button>
            )}
            <button type="button" onClick={dismissReplan} className={`${BTN_SECONDARY} tw-min-h-[40px] tw-text-sm`}>
              Keep outfits
            </button>
          </div>
        </div>
      )}

      {job && (
        <div className="tw-space-y-2">
          <StylistWorking
            since={job.since}
            text={job.count ? `Your stylist is planning ${plural(job.count, 'day')} of outfits…` : 'Your stylist is working on your trip…'}
            hint={job.count > 10 ? '2–6 min' : '1–3 min'}
          />
          <p className="tw-m-0 tw-px-1 tw-text-xs tw-text-stone-500">Keep this screen open until it&apos;s done. Your trip is already saved.</p>
        </div>
      )}
      {jobError && !job && (
        <ErrorBanner message={`Couldn't plan the outfits: ${jobError.message}`} onRetry={() => runPlan(jobError.opts)} onDismiss={() => setJobError(null)} />
      )}

      {!closetReady && (
        <Notice>Outfit planning needs at least one tagged top and one tagged bottom in your closet.</Notice>
      )}
      {closetReady && !job && unplanned.length > 0 && (
        <button type="button" onClick={planUnplanned} className={`${BTN_PRIMARY} tw-w-full`}>
          <span aria-hidden>✦</span> {planned === 0 ? 'Plan my outfits' : `Plan ${plural(unplanned.length, 'remaining day')}`}
        </button>
      )}

      {trip.guidance && (
        <section className="tw-rounded-2xl tw-bg-stone-900 tw-p-4 tw-text-white tw-space-y-3">
          <h3 className="tw-m-0 tw-font-serif tw-text-xl tw-font-normal">
            What to wear in {trip.country} in {fmtMonths(first, last)}
          </h3>
          {trip.guidance.summary && <p className="tw-m-0 tw-text-sm tw-leading-relaxed tw-text-stone-200">{trip.guidance.summary}</p>}
          {(trip.guidance.pack || []).length > 0 && (
            <div>
              <p className="tw-m-0 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">Bring</p>
              <ul className="tw-m-0 tw-mt-1 tw-pl-5 tw-text-sm tw-leading-relaxed tw-text-stone-200">
                {trip.guidance.pack.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </div>
          )}
          {(trip.guidance.avoid || []).length > 0 && (
            <div>
              <p className="tw-m-0 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">Avoid</p>
              <ul className="tw-m-0 tw-mt-1 tw-pl-5 tw-text-sm tw-leading-relaxed tw-text-stone-200">
                {trip.guidance.avoid.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}
      {trip.planInfo && trip.planInfo.note && <Notice>{trip.planInfo.note}</Notice>}

      {repeatInfo.repeats > 0 && (
        <Notice>
          {repeatInfo.notEnough
            ? `Not enough tops for a new one every day — ${plural(repeatInfo.repeats, 'repeat')}.`
            : `${plural(repeatInfo.repeats, 'top repeat')} in this plan.`}
        </Notice>
      )}

      <PhotoSwitch ownerPhotos={ownerPhotos} previewPhoto={previewPhoto} onChoose={choosePhotoPref} id="wd-trip-preview-photo" />

      <div className={`${CARD} tw-p-4`}>
        <Toggle
          on={!trip.noJacket}
          onChange={(v) => persist(v ? { ...trip, noJacket: false } : stripJackets({ ...trip, noJacket: true }, itemsById)).catch(() => {})}
          label="Include jackets"
        />
        <p className="tw-m-0 tw-mt-1 tw-text-xs tw-text-stone-500">
          {trip.noJacket ? 'Jackets are off: removed from every day and never suggested.' : 'Turn off to remove jackets from every day.'}
        </p>
      </div>

      <section className={`${CARD} tw-p-4 tw-space-y-3`} aria-label="What I'm packing">
        <div className="tw-flex tw-items-start tw-justify-between tw-gap-3">
          <div className="tw-min-w-0">
            <h3 className="tw-m-0 tw-font-serif tw-text-lg tw-font-normal">
              What I&apos;m packing{hasPicks(trip) ? ` (${pickSummary.total})` : ''}
            </h3>
            {hasPicks(trip) ? (
              <p className="tw-m-0 tw-mt-0.5 tw-text-sm tw-text-stone-600">
                {PACK_COUNT_LABEL.filter(([c]) => pickSummary.counts[c] > 0)
                  .map(([c, one, many]) => `${pickSummary.counts[c]} ${pickSummary.counts[c] === 1 ? one : many}`)
                  .join(' · ')}
              </p>
            ) : (
              <p className="tw-m-0 tw-mt-0.5 tw-text-sm tw-text-stone-500">Not picked yet — your stylist plans from your whole closet.</p>
            )}
          </div>
          <button type="button" onClick={openPacking} disabled={busy || !items.length} className={`${hasPicks(trip) ? BTN_SECONDARY : BTN_PRIMARY} tw-min-h-[40px] tw-shrink-0 tw-px-3 tw-text-sm`}>
            {hasPicks(trip) ? 'Change' : 'Pick clothes'}
          </button>
        </div>
        {hasPicks(trip) && pickSummary.hint && (
          <p className="tw-m-0 tw-text-xs tw-text-stone-500">
            {pickSummary.hint}
            {pickSummary.repeatHint ? ` — ${pickSummary.repeatHint}` : ''}
          </p>
        )}
        {pickThumbs.length > 0 && (
          <div className="tw-flex tw-gap-1.5 tw-overflow-x-auto tw-pb-1">
            {pickThumbs.map((it) => (
              <span key={it.id} className="tw-relative tw-block tw-h-12 tw-w-12 tw-shrink-0 tw-overflow-hidden tw-rounded-lg tw-bg-stone-100">
                {urls[it.image_path] && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={urls[it.image_path]} alt="" loading="lazy" className="tw-absolute tw-inset-0 tw-w-full tw-h-full tw-object-cover" />
                )}
              </span>
            ))}
          </div>
        )}
      </section>

      {packOffer && !busy && closetReady && planned > 0 && hasPicks(trip) && (
        <div className="tw-rounded-xl tw-border tw-border-solid tw-border-sky-200 tw-bg-sky-50 tw-px-4 tw-py-3 tw-space-y-3">
          <p className="tw-m-0 tw-text-sm tw-leading-snug tw-text-sky-900">
            Picks saved. Your outfits weren&apos;t changed
            {outside.length ? ` — ${plural(outside.length, 'day')} still use${outside.length === 1 ? 's' : ''} clothes you didn't pick` : ''}.
          </p>
          <div className="tw-flex tw-gap-2">
            <button type="button" onClick={replanAll} className={`${BTN_PRIMARY} tw-flex-1 tw-min-h-[40px] tw-text-sm`}>
              Re-plan with these clothes
            </button>
            <button type="button" onClick={() => setPackOffer(false)} className={`${BTN_SECONDARY} tw-min-h-[40px] tw-text-sm`}>
              Not now
            </button>
          </div>
        </div>
      )}

      <section className="tw-space-y-4">
        <SectionTitle>Day by day</SectionTitle>
        {days.map((d, i) => (
          <article key={d.date} className={`${CARD} tw-p-3 tw-space-y-3`}>
            <div className="tw-flex tw-items-start tw-gap-3 tw-px-1 tw-pt-1">
              <div className="tw-min-w-0 tw-flex-1">
                <p className="tw-m-0 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">
                  Day {i + 1} · {d.activity || 'Free day'}
                  {d.edited ? ' · Edited' : ''}
                </p>
                <p className="tw-m-0 tw-font-serif tw-text-lg tw-leading-tight">
                  {fmtDay(d.date)} <span className="tw-text-stone-500">· {d.city}</span>
                </p>
                <WeatherLine weather={d.weather} className="tw-mt-1" />
              </div>
              <button type="button" onClick={() => setEditDate(d.date)} disabled={busy} className={`${BTN_SECONDARY} tw-min-h-[40px] tw-px-3 tw-text-sm`}>
                Edit day
              </button>
            </div>

            {d.outfit ? (
              card(d.outfit, 'Day outfit')
            ) : d.planError ? (
              <div className="tw-rounded-xl tw-border tw-border-solid tw-border-amber-200 tw-bg-amber-50 tw-px-4 tw-py-3 tw-space-y-2">
                <p className="tw-m-0 tw-text-sm tw-leading-snug tw-text-amber-900">AI couldn&apos;t plan this day.{/couldn't plan/i.test(d.planError) ? '' : ` ${d.planError}`}</p>
                <div className="tw-flex tw-gap-2">
                  {closetReady && (
                    <button type="button" onClick={() => runPlan({ onlyDates: [d.date] })} disabled={busy} className={`${BTN_SECONDARY} tw-flex-1 tw-min-h-[40px] tw-text-sm`}>
                      ↻ Try again
                    </button>
                  )}
                  <button type="button" onClick={() => setEditDate(d.date)} disabled={busy} className={`${BTN_SECONDARY} tw-flex-1 tw-min-h-[40px] tw-text-sm`}>
                    Pick it myself
                  </button>
                </div>
              </div>
            ) : (
              <p className="tw-m-0 tw-rounded-xl tw-border tw-border-dashed tw-border-stone-300 tw-px-4 tw-py-4 tw-text-center tw-text-sm tw-text-stone-500">
                {busy ? 'Planning…' : 'No outfit planned yet.'}
              </p>
            )}
            {d.outfit && d.planWarning && <p className="tw-m-0 tw-px-1 tw-text-xs tw-text-amber-700">{d.planWarning}</p>}

            {d.evening && (
              <div className="tw-space-y-2">
                <p className="tw-m-0 tw-px-1 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">Evening</p>
                {d.eveningOutfit ? (
                  card(d.eveningOutfit, 'Evening outfit')
                ) : (
                  <p className="tw-m-0 tw-rounded-xl tw-border tw-border-dashed tw-border-stone-300 tw-px-4 tw-py-3 tw-text-center tw-text-sm tw-text-stone-500">
                    {d.eveningError || (busy ? 'Planning…' : 'No evening outfit yet — tap Edit day.')}
                  </p>
                )}
                {d.eveningOutfit && d.eveningWarning && <p className="tw-m-0 tw-px-1 tw-text-xs tw-text-amber-700">{d.eveningWarning}</p>}
              </div>
            )}
          </article>
        ))}
      </section>

      <section>
        <SectionTitle right={packing.total > 0 && <span className="tw-text-sm tw-text-stone-500">{packing.packedCount}/{packing.total} packed</span>}>Packing list</SectionTitle>
        {packing.total === 0 ? (
          <p className="tw-m-0 tw-text-sm tw-text-stone-500">Your packing list appears once outfits are planned.</p>
        ) : (
          <div className="tw-space-y-4">
            {packing.groups.map((g) => (
              <div key={g.category}>
                <p className="tw-m-0 tw-mb-1 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">{GROUP_LABEL[g.category] || g.category}</p>
                <ul className={`${CARD} tw-m-0 tw-list-none tw-overflow-hidden tw-p-0`}>
                  {g.entries.map((e) => (
                    <li key={e.id} className="tw-border-0 tw-border-b tw-border-solid tw-border-stone-100 last:tw-border-b-0">
                      <label className="tw-flex tw-min-h-[56px] tw-items-center tw-gap-3 tw-px-3 tw-py-2 tw-cursor-pointer">
                        <input type="checkbox" checked={e.packed} onChange={() => togglePacked(e.id)} className="tw-h-5 tw-w-5 tw-shrink-0 tw-accent-stone-900" />
                        <span className="tw-relative tw-block tw-h-11 tw-w-11 tw-shrink-0 tw-overflow-hidden tw-rounded-lg tw-bg-stone-100">
                          {e.item && urls[e.item.image_path] && (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={urls[e.item.image_path]} alt="" loading="lazy" className="tw-absolute tw-inset-0 tw-w-full tw-h-full tw-object-cover" />
                          )}
                        </span>
                        <span className={`tw-min-w-0 tw-flex-1 tw-text-sm tw-capitalize ${e.packed ? 'tw-text-stone-400 tw-line-through' : 'tw-text-stone-800'}`}>
                          {e.item ? e.item.subcategory || CATEGORY_LABEL[e.item.category] || 'Item' : 'Removed from closet'}
                        </span>
                        <span className="tw-shrink-0 tw-text-xs tw-text-stone-400">{plural(e.days, 'day')}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>

      {packing.unused.length > 0 && (
        <section aria-label="Picked but not used in any day">
          <p className="tw-m-0 tw-mb-1 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">Picked but not used in any day</p>
          <ul className="tw-m-0 tw-flex tw-list-none tw-flex-wrap tw-gap-2 tw-p-0">
            {packing.unused.map((u) => (
              <li key={u.id} className="tw-flex tw-items-center tw-gap-2 tw-rounded-full tw-border tw-border-solid tw-border-stone-200 tw-bg-white tw-py-1 tw-pl-1 tw-pr-3">
                <span className="tw-relative tw-block tw-h-7 tw-w-7 tw-shrink-0 tw-overflow-hidden tw-rounded-full tw-bg-stone-100">
                  {urls[u.item.image_path] && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={urls[u.item.image_path]} alt="" loading="lazy" className="tw-absolute tw-inset-0 tw-w-full tw-h-full tw-object-cover" />
                  )}
                </span>
                <span className="tw-text-xs tw-capitalize tw-text-stone-600">{u.item.subcategory || CATEGORY_LABEL[u.item.category] || 'Item'}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <button type="button" onClick={remove} disabled={deleting || busy} className={`${BTN_DANGER} tw-w-full`}>
        {deleting ? <Spinner className="tw-w-4 tw-h-4" /> : null}
        Delete trip
      </button>

      {editDate && (
        <TripDayEditor
          trip={trip}
          date={editDate}
          items={items}
          itemsById={itemsById}
          urls={urls}
          closetReady={closetReady}
          onClose={() => setEditDate(null)}
          onSave={saveDay}
        />
      )}
      {packDraft && (
        <Sheet label="What I'm packing" onClose={() => setPackDraft(null)}>
          <div className="tw-space-y-4">
            <div>
              <h3 className="tw-m-0 tw-font-serif tw-text-xl tw-font-normal">What I&apos;m packing</h3>
              <p className="tw-m-0 tw-mt-1 tw-text-sm tw-text-stone-500">Your stylist plans each day using only these. Saving doesn&apos;t change your outfits.</p>
            </div>
            <PackPicker items={items} urls={urls} selected={packDraft} onChange={setPackDraft} days={days.length} noJacket={!!trip.noJacket} />
            <div className="tw-sticky tw-bottom-0 tw-flex tw-gap-3 tw-bg-stone-50 tw-py-3">
              <button type="button" onClick={() => setPackDraft(null)} className={BTN_SECONDARY}>
                Cancel
              </button>
              <button type="button" onClick={savePacking} disabled={!!draftSummary.problem} className={`${BTN_PRIMARY} tw-flex-1`}>
                {draftSummary.problem || `Save ${plural(draftSummary.total, 'piece')}`}
              </button>
            </div>
          </div>
        </Sheet>
      )}
      {tryOn && (
        <TryOnSheet
          outfit={tryOn.outfit}
          itemIds={tryOn.itemIds}
          photo={tryOn.photo}
          onClose={() => {
            setTryOn(null)
            bumpLooks()
          }}
          onGoToMe={onGoToMe || (() => {})}
        />
      )}
    </div>
  )
}
