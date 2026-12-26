import { useEffect, useMemo, useRef, useState } from 'react'
import { runJob } from 'Lib/wardrobe/jobs'
import { ACTIVITIES } from 'Lib/wardrobe/trips'
import {
  SLOT_LABEL,
  SLOT_MAX,
  SLOT_OPTIONAL,
  SLOT_ORDER,
  TRIP_JOB_TIMEOUT_MS,
  addPackIds,
  buildTripJobParams,
  dayFieldsFromResult,
  fmtDay,
  hasPicks,
  outfitProblem,
  outfitSlots,
  setSlot,
  topUsage,
} from 'Lib/wardrobe/tripPlan'
import { BTN_PRIMARY, BTN_SECONDARY, BTN_GHOST, CARD, LABEL, Spinner, ErrorBanner, Notice, StylistWorking, CATEGORY_LABEL } from './ui'
import { Chip, Sheet, Toggle, WeatherLine } from './TripBits'

const EMPTY_OUTFIT = { itemIds: [], name: 'Your pick', reason: '' }

function Thumb({ item, url, className = 'tw-w-14 tw-h-14' }) {
  return (
    <div className={`tw-relative tw-shrink-0 tw-overflow-hidden tw-rounded-xl tw-bg-stone-100 ${className}`}>
      {item && url && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" loading="lazy" className="tw-absolute tw-inset-0 tw-w-full tw-h-full tw-object-cover" />
      )}
    </div>
  )
}

const itemName = (it) => (it ? it.subcategory || CATEGORY_LABEL[it.category] || 'Item' : '')

/**
 * Bottom sheet to edit one trip day: activity / evening, each outfit slot (Top, Bottom, Jacket, Shoes, Extras),
 * "Pick the whole day myself", or "Ask AI to redo this day" keeping chosen pieces.
 * onSave(day) → Promise (the parent saves the trip). Saved days are marked edited: true.
 */
export default function TripDayEditor({ trip, date, items, itemsById, urls, closetReady, onClose, onSave }) {
  const day = trip.days.find((d) => d.date === date)
  const dayIndex = trip.days.findIndex((d) => d.date === date)
  const [draft, setDraft] = useState(() => ({
    activity: day.activity || '',
    evening: !!day.evening,
    outfit: day.outfit || null,
    eveningOutfit: day.eveningOutfit || null,
    planWarning: day.planWarning || null,
    eveningWarning: day.eveningWarning || null,
  }))
  const [target, setTarget] = useState('day') // 'day' | 'evening'
  const [picker, setPicker] = useState(null) // { slot, queue: [slot...] } — queue = "pick the whole day" steps left
  const [multi, setMulti] = useState([]) // accessory multi-select in the picker
  const [showAll, setShowAll] = useState(false) // picker: whole closet instead of only what I'm packing
  const [keep, setKeep] = useState([]) // day-outfit ids to keep when asking the AI
  const [ai, setAi] = useState(null) // started-at ms while the AI is redoing the day
  const [aiError, setAiError] = useState(null)
  const [aiNote, setAiNote] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const [settingsChanged, setSettingsChanged] = useState(false)
  const closed = useRef(false)
  useEffect(
    () => () => {
      closed.current = true
    },
    []
  )

  const dayNumber = useMemo(() => {
    const m = {}
    trip.days.forEach((d, i) => {
      m[d.date] = i + 1
    })
    return m
  }, [trip.days])
  const usage = useMemo(() => topUsage(trip, itemsById, { excludeDate: date }), [trip, itemsById, date])
  const packSet = useMemo(() => (hasPicks(trip) ? new Set(trip.packIds.map((id) => String(id).toLowerCase())) : null), [trip])
  const isPacked = (it) => !packSet || packSet.has(String(it.id).toLowerCase())

  const key = target === 'evening' ? 'eveningOutfit' : 'outfit'
  const current = draft[key]
  const slots = outfitSlots(current, itemsById)
  const dayPieces = outfitSlots(draft.outfit, itemsById)
  const dayPieceList = SLOT_ORDER.flatMap((s) => dayPieces[s])

  const updateOutfit = (k, outfit) => setDraft((d) => ({ ...d, [k]: outfit, [k === 'outfit' ? 'planWarning' : 'eveningWarning']: null }))

  const openPicker = (slot, queue = []) => {
    setMulti(slot === 'accessory' ? slots.accessory.map((it) => it.id) : [])
    setShowAll(false)
    setPicker({ slot, queue })
  }

  const choose = (slot, ids) => {
    const next = setSlot(current || EMPTY_OUTFIT, slot, ids, itemsById)
    updateOutfit(key, next)
    if (key === 'outfit') setKeep((k) => k.filter((id) => next.itemIds.includes(id)))
    if (picker && picker.queue.length) {
      const [nextSlot, ...rest] = picker.queue
      setMulti([])
      setShowAll(false)
      setPicker({ slot: nextSlot, queue: rest })
    } else {
      setPicker(null)
    }
  }

  const pickWholeDay = () => {
    const present = SLOT_ORDER.filter((s) => items.some((it) => it.category === s))
    if (!present.length) return
    updateOutfit(key, { ...EMPTY_OUTFIT })
    if (key === 'outfit') setKeep([])
    setMulti([])
    setShowAll(false)
    setPicker({ slot: present[0], queue: present.slice(1) })
  }

  const toggleKeep = (id) => setKeep((k) => (k.includes(id) ? k.filter((x) => x !== id) : [...k, id]))

  const askAi = async () => {
    setAi(Date.now())
    setAiError(null)
    setAiNote(null)
    try {
      const dayDraft = { ...day, activity: draft.activity, evening: draft.evening }
      // Kept pieces from outside the picks join them for this job (the server drops unpicked keep ids).
      const packIds = addPackIds(trip.packIds, keep)
      const tripForJob = { ...trip, ...(packIds ? { packIds } : {}), days: trip.days.map((d) => (d.date === date ? dayDraft : d)) }
      const params = buildTripJobParams(tripForJob, {
        onlyDates: [date],
        keep: keep.length ? { [date]: keep } : undefined,
        includeGuidance: false,
      })
      const result = await runJob('trip', params, { timeoutMs: TRIP_JOB_TIMEOUT_MS, isCancelled: () => closed.current })
      if (closed.current || !result) return
      const r = (result.days || []).find((x) => x.date === date)
      if (!r) throw new Error("The AI didn't return this day. Please try again.")
      const f = dayFieldsFromResult(r)
      if (!f.outfit) {
        setAiError(f.planError)
        return
      }
      setDraft((d) => {
        const next = { ...d, outfit: f.outfit, planWarning: f.planWarning }
        if (d.evening && Object.prototype.hasOwnProperty.call(f, 'eveningOutfit') && f.eveningOutfit) {
          next.eveningOutfit = f.eveningOutfit
          next.eveningWarning = f.eveningWarning
        }
        return next
      })
      setKeep([])
      setSettingsChanged(false)
      setAiNote(f.eveningError && draft.evening ? `New day outfit ready. ${f.eveningError} Review and tap Save.` : 'New outfit ready — review it and tap Save.')
    } catch (e) {
      if (!closed.current) setAiError(e.message)
    } finally {
      if (!closed.current) setAi(null)
    }
  }

  const save = async () => {
    const dayProblem = outfitProblem(draft.outfit, itemsById)
    if (dayProblem) {
      setTarget('day')
      setError(`Day outfit: ${dayProblem}`)
      return
    }
    const ev = draft.evening && draft.eveningOutfit && draft.eveningOutfit.itemIds.length ? draft.eveningOutfit : null
    if (ev) {
      const evProblem = outfitProblem(ev, itemsById)
      if (evProblem) {
        setTarget('evening')
        setError(`Evening outfit: ${evProblem}`)
        return
      }
    }
    setSaving(true)
    setError(null)
    try {
      await onSave({
        ...day,
        activity: draft.activity,
        evening: draft.evening,
        outfit: draft.outfit,
        eveningOutfit: draft.evening ? ev : null,
        planError: null,
        planWarning: draft.planWarning || null,
        eveningError: null,
        eveningWarning: (ev && draft.eveningWarning) || null,
        edited: true,
      })
    } catch (e) {
      setError(e.message)
      setSaving(false)
    }
  }

  const busy = saving || !!ai

  // ------------------------------------------------------------ picker view
  if (picker) {
    const { slot, queue } = picker
    const chosen = slots[slot].map((it) => it.id)
    const max = SLOT_MAX[slot] || 1
    const all = items.filter((it) => it.category === slot)
    const selectedNow = slot === 'accessory' ? multi : chosen
    // Picked items first; the rest of the closet only behind "Show whole closet" (current choices always shown).
    const packedOpts = all.filter((it) => isPacked(it) || selectedNow.includes(it.id))
    const otherOpts = all.filter((it) => !packedOpts.includes(it))
    const options = showAll ? packedOpts.concat(otherOpts) : packedOpts
    return (
      <Sheet label={`Choose ${SLOT_LABEL[slot]}`} onClose={() => setPicker(null)}>
        <div className="tw-space-y-4 tw-pb-2">
          <div className="tw-flex tw-items-end tw-justify-between tw-gap-3">
            <div>
              <p className="tw-m-0 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">
                {fmtDay(date)} · {target === 'evening' ? 'Evening' : 'Day'}
                {queue.length > 0 ? ` · ${queue.length} more after this` : ''}
              </p>
              <h3 className="tw-m-0 tw-mt-1 tw-font-serif tw-text-xl tw-font-normal">
                Choose {slot === 'accessory' ? `extras (up to ${max})` : `a ${SLOT_LABEL[slot].toLowerCase()}`}
              </h3>
            </div>
            <button type="button" onClick={() => setPicker(null)} className={`${BTN_GHOST} tw-min-h-[36px] tw-px-2.5 tw-text-sm`}>
              {queue.length ? 'Stop' : 'Cancel'}
            </button>
          </div>

          {options.length === 0 ? (
            <Notice>
              {all.length ? `You didn't pick any ${CATEGORY_LABEL[slot].toLowerCase()} pieces for this trip.` : `No ${CATEGORY_LABEL[slot].toLowerCase()} pieces in your closet yet.`}
            </Notice>
          ) : (
            <div className="tw-grid tw-grid-cols-3 tw-gap-2">
              {options.map((it) => {
                const on = slot === 'accessory' ? multi.includes(it.id) : chosen.includes(it.id)
                const used = slot === 'top' ? usage[String(it.id).toLowerCase()] : null
                const notPacked = !isPacked(it)
                return (
                  <button
                    key={it.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => {
                      if (slot === 'accessory') {
                        setMulti((m) => (m.includes(it.id) ? m.filter((x) => x !== it.id) : m.length >= max ? m : [...m, it.id]))
                      } else {
                        choose(slot, [it.id])
                      }
                    }}
                    className="tw-block tw-w-full tw-min-w-0 tw-m-0 tw-p-0 tw-text-left tw-border-0 tw-bg-transparent active:tw-bg-transparent focus:tw-border-0 tw-cursor-pointer"
                  >
                    <div className={`tw-relative tw-aspect-square tw-w-full tw-overflow-hidden tw-rounded-xl tw-bg-stone-100 ${on ? 'tw-ring-2 tw-ring-stone-900 tw-ring-offset-2' : ''}`}>
                      {urls[it.image_path] && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={urls[it.image_path]} alt={itemName(it)} loading="lazy" className="tw-absolute tw-inset-0 tw-w-full tw-h-full tw-object-cover" />
                      )}
                      {on && (
                        <span className="tw-absolute tw-right-1.5 tw-top-1.5 tw-flex tw-h-6 tw-w-6 tw-items-center tw-justify-center tw-rounded-full tw-bg-stone-900 tw-text-xs tw-text-white">✓</span>
                      )}
                      {notPacked && (
                        <span className="tw-absolute tw-left-1.5 tw-top-1.5 tw-rounded-full tw-bg-white/90 tw-px-2 tw-py-0.5 tw-text-[10px] tw-font-semibold tw-text-stone-700">Not packed</span>
                      )}
                      {used && used.length > 0 && (
                        <span className="tw-absolute tw-left-1.5 tw-bottom-1.5 tw-rounded-full tw-bg-amber-100 tw-px-2 tw-py-0.5 tw-text-[10px] tw-font-semibold tw-text-amber-900">
                          Day {used.map((d) => dayNumber[d]).sort((a, b) => a - b).join(', ')}
                        </span>
                      )}
                    </div>
                    <p className="tw-m-0 tw-mt-1 tw-truncate tw-text-xs tw-capitalize tw-text-stone-600">{itemName(it)}</p>
                  </button>
                )
              })}
            </div>
          )}
          {slot === 'top' && <p className="tw-m-0 tw-text-xs tw-text-stone-500">“Day N” = already worn on another day of this trip.</p>}
          {packSet && (otherOpts.length > 0 || showAll) && (
            <div>
              <button type="button" onClick={() => setShowAll((v) => !v)} className={`${BTN_GHOST} tw-w-full tw-text-sm`}>
                {showAll ? "Only what I'm packing" : `Show whole closet (${otherOpts.length} more)`}
              </button>
              {showAll && <p className="tw-m-0 tw-text-center tw-text-xs tw-text-stone-500">Choosing a piece you didn&apos;t pick adds it to what you&apos;re packing.</p>}
            </div>
          )}

          <div className="tw-space-y-2">
            {slot === 'accessory' && options.length > 0 && (
              <button type="button" onClick={() => choose(slot, multi)} className={`${BTN_PRIMARY} tw-w-full`}>
                {multi.length ? `Use ${multi.length} extra${multi.length === 1 ? '' : 's'}` : 'No extras'}
              </button>
            )}
            {slot === 'outerwear' && options.length > 0 && (
              <button type="button" onClick={() => choose(slot, [])} className={`${BTN_SECONDARY} tw-w-full`}>
                None
              </button>
            )}
            {(options.length === 0 || (queue.length > 0 && slot === 'shoes')) && (
              <button type="button" onClick={() => choose(slot, chosen)} className={`${BTN_SECONDARY} tw-w-full`}>
                {queue.length ? 'Skip' : 'Back'}
              </button>
            )}
          </div>
        </div>
      </Sheet>
    )
  }

  // ------------------------------------------------------------ main view
  const topItem = slots.top[0]
  const topUsedOn = topItem ? usage[String(topItem.id).toLowerCase()] || [] : []
  const warning = target === 'evening' ? draft.eveningWarning : draft.planWarning

  return (
    <Sheet label={`Edit ${fmtDay(date)}`} onClose={onClose} locked={saving}>
      <div className="tw-space-y-5 tw-pb-2">
        <div>
          <p className="tw-m-0 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">Day {dayIndex + 1}</p>
          <h3 className="tw-m-0 tw-mt-1 tw-font-serif tw-text-2xl tw-font-normal tw-leading-tight">
            {fmtDay(date)} <span className="tw-text-stone-500">· {day.city}</span>
          </h3>
          <WeatherLine weather={day.weather} className="tw-mt-1" />
        </div>

        <div>
          <span className={LABEL}>Activity</span>
          <div className="tw-flex tw-flex-wrap tw-gap-2">
            {ACTIVITIES.map((a) => (
              <Chip
                key={a}
                on={draft.activity === a}
                disabled={busy}
                onClick={() => {
                  setDraft((d) => ({ ...d, activity: a }))
                  if (a !== draft.activity) setSettingsChanged(true)
                }}
              >
                {a}
              </Chip>
            ))}
          </div>
          <div className="tw-mt-2">
            <Toggle
              on={draft.evening}
              disabled={busy}
              label="Evening outfit"
              onChange={(v) => {
                setDraft((d) => ({ ...d, evening: v }))
                if (!v) setTarget('day')
                setSettingsChanged(true)
              }}
            />
          </div>
          {settingsChanged && closetReady && (
            <p className="tw-m-0 tw-mt-1 tw-text-xs tw-text-stone-500">Changed the plan for this day? Ask the AI below to redo the outfit{draft.evening ? 's' : ''}, or change pieces yourself.</p>
          )}
        </div>

        {draft.evening && (
          <div role="tablist" aria-label="Outfit" className="tw-grid tw-grid-cols-2 tw-gap-1 tw-rounded-full tw-bg-stone-200/70 tw-p-1">
            {[
              ['day', 'Day outfit'],
              ['evening', 'Evening outfit'],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={target === id}
                onClick={() => setTarget(id)}
                className={`tw-m-0 tw-min-h-[36px] tw-px-3 tw-rounded-full tw-border-0 focus:tw-border-0 tw-text-sm tw-font-medium tw-cursor-pointer ${
                  target === id ? 'tw-bg-white tw-text-stone-900 tw-shadow-sm' : 'tw-bg-transparent tw-text-stone-500'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        <section className={`${CARD} tw-overflow-hidden`}>
          {SLOT_ORDER.filter((slot) => !(trip.noJacket && slot === 'outerwear')).map((slot) => {
            const pieces = slots[slot]
            return (
              <div key={slot} className="tw-flex tw-items-center tw-gap-3 tw-border-0 tw-border-b tw-border-solid tw-border-stone-100 tw-px-3 tw-py-2.5 last:tw-border-b-0">
                <div className="tw-flex tw-shrink-0 tw-gap-1">
                  {pieces.length ? pieces.map((it) => <Thumb key={it.id} item={it} url={urls[it.image_path]} />) : <div className="tw-flex tw-w-14 tw-h-14 tw-items-center tw-justify-center tw-rounded-xl tw-border tw-border-dashed tw-border-stone-300 tw-text-xs tw-text-stone-400">—</div>}
                </div>
                <div className="tw-min-w-0 tw-flex-1">
                  <p className="tw-m-0 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">{SLOT_LABEL[slot]}</p>
                  <p className="tw-m-0 tw-truncate tw-text-sm tw-capitalize tw-text-stone-800">{pieces.length ? pieces.map(itemName).join(', ') : SLOT_OPTIONAL[slot] ? 'None' : 'Not chosen'}</p>
                  {slot === 'top' && topUsedOn.length > 0 && (
                    <p className="tw-m-0 tw-text-xs tw-text-amber-700">Also worn on {topUsedOn.map(fmtDay).join(', ')}</p>
                  )}
                </div>
                <button type="button" onClick={() => openPicker(slot)} disabled={busy} className={`${BTN_SECONDARY} tw-min-h-[40px] tw-px-3 tw-text-sm`}>
                  Change
                </button>
              </div>
            )
          })}
        </section>
        {warning && <p className="tw-m-0 -tw-mt-3 tw-text-xs tw-text-amber-700">{warning}</p>}

        <button type="button" onClick={pickWholeDay} disabled={busy} className={`${BTN_SECONDARY} tw-w-full`}>
          Pick the whole {target === 'evening' ? 'evening' : 'day'} myself
        </button>

        {closetReady && (
          <section className={`${CARD} tw-p-4 tw-space-y-3`}>
            <p className="tw-m-0 tw-font-serif tw-text-lg">Ask AI to redo this day</p>
            {dayPieceList.length > 0 ? (
              <div>
                <p className="tw-m-0 tw-mb-1 tw-text-sm tw-text-stone-500">Keep these pieces (optional):</p>
                {dayPieceList.map((it) => (
                  <label key={it.id} className="tw-flex tw-min-h-[44px] tw-items-center tw-gap-3 tw-cursor-pointer">
                    <input type="checkbox" checked={keep.includes(it.id)} onChange={() => toggleKeep(it.id)} disabled={busy} className="tw-h-5 tw-w-5 tw-shrink-0 tw-accent-stone-900" />
                    <Thumb item={it} url={urls[it.image_path]} className="tw-w-9 tw-h-9" />
                    <span className="tw-text-sm tw-capitalize tw-text-stone-800">{itemName(it)}</span>
                  </label>
                ))}
              </div>
            ) : null}
            {ai ? (
              <StylistWorking since={ai} text="Your stylist is redoing this day…" hint="1–3 min, keep this open" />
            ) : (
              <button type="button" onClick={askAi} disabled={busy} className={`${BTN_SECONDARY} tw-w-full`}>
                <span aria-hidden>✦</span> {keep.length ? `Redo, keeping ${keep.length} piece${keep.length === 1 ? '' : 's'}` : 'Redo this day'}
              </button>
            )}
            {aiError && <ErrorBanner message={aiError} onRetry={ai ? undefined : askAi} />}
            {aiNote && !aiError && <p className="tw-m-0 tw-text-sm tw-text-emerald-700">✓ {aiNote}</p>}
          </section>
        )}

        <ErrorBanner message={error} onDismiss={() => setError(null)} />

        <div className="tw-flex tw-gap-3">
          <button type="button" onClick={onClose} disabled={saving} className={BTN_SECONDARY}>
            Cancel
          </button>
          <button type="button" onClick={save} disabled={busy} className={`${BTN_PRIMARY} tw-flex-1`}>
            {saving ? <Spinner light className="tw-w-4 tw-h-4" /> : null}
            {saving ? 'Saving…' : 'Save day'}
          </button>
        </div>
      </div>
    </Sheet>
  )
}
