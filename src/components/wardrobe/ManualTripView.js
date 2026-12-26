// "My own plan" trip: the owner builds every outfit, day by day. The AI only suggests changes (job 'improve') that
// the owner accepts or ignores. "Lock plan" hides editing and shows a quick preview picture of each outfit.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { runJob, pollJob, rememberJob, forgetJob, recallJob } from 'Lib/wardrobe/jobs'
import { deleteTrip, saveTrip } from 'Lib/wardrobe/trips'
import {
  IMPROVE_JOB_TIMEOUT_MS,
  MAX_DAY_OUTFITS,
  MAX_NOTE,
  MAX_REQUEST,
  PREVIEW_MAX_ITEMS,
  addSuggestions,
  applySuggestion,
  buildImproveParams,
  clearSuggestionNote,
  dropSuggestion,
  duplicateOutfit,
  manualPackingList,
  outfitCount,
  outfitsLostBy,
  removeOutfit,
  setDayCount,
  setDayNote,
  suggestionApplies,
  suggestionsFor,
  upsertOutfit,
  usesText,
} from 'Lib/wardrobe/manualTrip'
import OutfitCard from './OutfitCard'
import TryOnSheet from './TryOnSheet'
import PackPicker from './PackPicker'
import ManualOutfitEditor, { Thumb, itemName } from './ManualOutfitEditor'
import { DayStepper } from './ManualTripSetup'
import { usePreviewPhoto, PhotoSwitch } from './PreviewPhoto'
import { INPUT_STYLE, Sheet, WhenVisible } from './TripBits'
import { BTN_PRIMARY, BTN_SECONDARY, BTN_GHOST, BTN_DANGER, CARD, INPUT, LABEL, CATEGORY_LABEL, Spinner, ErrorBanner, Notice, SectionTitle, StylistWorking } from './ui'

const GROUP_LABEL = { ...CATEGORY_LABEL, accessory: 'Extras', other: 'Other' }
const SMALL_BTN = 'tw-min-h-[36px] tw-px-2.5 tw-text-sm'
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const lc = (id) => String(id || '').toLowerCase()

/** "Tell the AI what you're thinking (optional)" + Get suggestions / Cancel. */
function AskBox({ id, placeholder, onSubmit, onCancel }) {
  const [text, setText] = useState('')
  return (
    <div className="tw-space-y-2 tw-rounded-xl tw-border tw-border-solid tw-border-stone-200 tw-bg-stone-50 tw-p-3">
      <label htmlFor={id} className={LABEL}>
        Tell the AI what you&apos;re thinking (optional)
      </label>
      <textarea
        id={id}
        rows={2}
        value={text}
        maxLength={MAX_REQUEST}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        className={`${INPUT} tw-resize-none`}
        style={INPUT_STYLE}
      />
      <div className="tw-flex tw-gap-2">
        <button type="button" onClick={() => onSubmit(text)} className={`${BTN_PRIMARY} tw-flex-1 tw-min-h-[40px] tw-text-sm`}>
          <span aria-hidden>✦</span> Get suggestions
        </button>
        <button type="button" onClick={onCancel} className={`${BTN_SECONDARY} tw-min-h-[40px] tw-text-sm`}>
          Cancel
        </button>
      </div>
    </div>
  )
}

function ThumbRow({ ids, byId, urls }) {
  return (
    <span className="tw-flex tw-flex-wrap tw-gap-1">
      {ids.map((id) => (
        <span key={id} title={itemName(byId[lc(id)])}>
          <Thumb item={byId[lc(id)]} urls={urls} className="tw-h-10 tw-w-10" />
        </span>
      ))}
    </span>
  )
}

/** One AI suggestion: what changes, why, Accept / Ignore. */
function SuggestionCard({ s, trip, byId, urls, onAccept, onIgnore }) {
  const ok = suggestionApplies(trip, s)
  return (
    <li className="tw-rounded-xl tw-border tw-border-solid tw-border-sky-200 tw-bg-sky-50 tw-p-3 tw-space-y-2">
      <div>
        <p className="tw-m-0 tw-text-sm tw-font-semibold tw-text-sky-950">{s.title}</p>
        {s.reason && <p className="tw-m-0 tw-mt-0.5 tw-text-sm tw-leading-snug tw-text-sky-900">{s.reason}</p>}
      </div>
      {s.kind === 'new' ? (
        <div className="tw-space-y-1">
          <p className="tw-m-0 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wide tw-text-sky-800">
            New outfit · Day {s.newOutfit.dayIndex} · {s.newOutfit.label}
          </p>
          <ThumbRow ids={s.newOutfit.itemIds} byId={byId} urls={urls} />
        </div>
      ) : (
        <div className="tw-space-y-1.5">
          {s.scope === 'plan' && (
            <p className="tw-m-0 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wide tw-text-sky-800">
              {(() => {
                const day = trip.days.find((d) => d.outfits.some((o) => o.id === s.outfitId))
                const o = day && day.outfits.find((x) => x.id === s.outfitId)
                return o ? `Day ${day.index} · ${o.label}` : 'Outfit removed'
              })()}
            </p>
          )}
          {s.add.length > 0 && (
            <div className="tw-flex tw-items-center tw-gap-2">
              <span className="tw-w-14 tw-shrink-0 tw-text-xs tw-font-medium tw-text-emerald-700">+ Add</span>
              <ThumbRow ids={s.add} byId={byId} urls={urls} />
            </div>
          )}
          {s.remove.length > 0 && (
            <div className="tw-flex tw-items-center tw-gap-2">
              <span className="tw-w-14 tw-shrink-0 tw-text-xs tw-font-medium tw-text-rose-700">− Remove</span>
              <ThumbRow ids={s.remove} byId={byId} urls={urls} />
            </div>
          )}
        </div>
      )}
      <div className="tw-flex tw-gap-2">
        <button type="button" onClick={() => onAccept(s)} disabled={!ok} className={`${BTN_PRIMARY} tw-flex-1 tw-min-h-[40px] tw-text-sm`}>
          {ok ? 'Accept' : 'No longer fits'}
        </button>
        <button type="button" onClick={() => onIgnore(s)} className={`${BTN_SECONDARY} tw-min-h-[40px] tw-text-sm`}>
          Ignore
        </button>
      </div>
    </li>
  )
}

/** Running / error / note / suggestions for one AI request target ('plan' or an outfit id). */
function AiPanel({ k, ai, aiError, trip, byId, urls, onAccept, onIgnore, onRetry, onDismissError, onDismissNote }) {
  const list = suggestionsFor(trip, k)
  const note = (trip.suggestionNotes || {})[k]
  const running = ai && ai.key === k
  const err = aiError && aiError.key === k ? aiError : null
  if (!running && !err && !list.length && !note) return null
  return (
    <div className="tw-space-y-2">
      {running && (
        <div className="tw-space-y-1.5">
          <StylistWorking since={ai.since} text={k === 'plan' ? 'Your stylist is reviewing your plan…' : 'Your stylist is looking at this outfit…'} hint="30–120s" />
          <p className="tw-m-0 tw-px-1 tw-text-xs tw-text-stone-500">Keep this screen open until it&apos;s done. Your plan is already saved.</p>
        </div>
      )}
      {err && <ErrorBanner message={`Couldn't get suggestions: ${err.message}`} onRetry={err.opts ? onRetry : undefined} onDismiss={onDismissError} />}
      {note && !running && (
        <div className="tw-flex tw-items-start tw-gap-2 tw-rounded-xl tw-bg-stone-100 tw-px-3 tw-py-2">
          <p className="tw-m-0 tw-flex-1 tw-text-sm tw-text-stone-700">
            <span aria-hidden>✦</span> {note}
          </p>
          <button type="button" aria-label="Dismiss" onClick={() => onDismissNote(k)} className={`${BTN_GHOST} tw-min-h-[28px] tw-px-1.5 tw-text-base`}>
            ×
          </button>
        </div>
      )}
      {!running && list.length > 0 && (
        <ul className="tw-m-0 tw-list-none tw-space-y-2 tw-p-0" aria-label="AI suggestions">
          {list.map((s) => (
            <SuggestionCard key={s.id} s={s} trip={trip} byId={byId} urls={urls} onAccept={onAccept} onIgnore={onIgnore} />
          ))}
        </ul>
      )}
    </div>
  )
}

/** Day note: edited locally, saved on blur. */
function DayNote({ day, onSave }) {
  const [text, setText] = useState(day.note || '')
  useEffect(() => setText(day.note || ''), [day.note])
  return (
    <input
      type="text"
      value={text}
      maxLength={MAX_NOTE}
      aria-label={`Day ${day.index}: what I'm thinking`}
      placeholder="What I'm thinking (optional) — e.g. museum, then dinner"
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        if (text !== (day.note || '')) onSave(text)
      }}
      className={`${INPUT} tw-py-2.5 tw-text-sm`}
      style={INPUT_STYLE}
    />
  )
}

/**
 * initialTrip: a saved manual trip. items/itemsById/urls: the closet.
 */
export default function ManualTripView({ initialTrip, items, itemsById, urls, itemsLoading, onBack, onDeleted, onGoToMe }) {
  const [trip, setTrip] = useState(initialTrip)
  const tripRef = useRef(initialTrip)
  const saveQueue = useRef(Promise.resolve())
  const mounted = useRef(true)
  const [saveError, setSaveError] = useState(null)
  const [editor, setEditor] = useState(null) // { dayIndex, outfit|null }
  const [asking, setAsking] = useState(null) // 'plan' | outfitId — ask box open
  const [ai, setAi] = useState(null) // { key, since }
  const [aiError, setAiError] = useState(null) // { key, message, opts }
  const [daysSheet, setDaysSheet] = useState(null) // { name, dayCount }
  const [packDraft, setPackDraft] = useState(null)
  const [tryOn, setTryOn] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const { ownerPhotos, previewPhoto, choosePhotoPref, looksVersion, bumpLooks } = usePreviewPhoto()
  const jobSlot = `manual.${initialTrip.id}`

  useEffect(
    () => () => {
      mounted.current = false
    },
    []
  )

  const byId = useMemo(() => {
    const m = {}
    items.forEach((it) => {
      m[lc(it.id)] = it
    })
    return m
  }, [items])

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

  /** Applies a pure change (fn(trip) → trip) and saves; a thrown Error (e.g. a full day) is shown. */
  const change = (fn) => {
    try {
      persist(fn(tripRef.current)).catch(() => {})
    } catch (e) {
      setSaveError(e.message)
    }
  }

  // ------------------------------------------------------------ AI suggestions
  const finishAi = useCallback(
    async (promise, key, opts) => {
      try {
        const result = await promise
        if (!mounted.current || !result) return
        forgetJob(jobSlot)
        await persist(addSuggestions(tripRef.current, result)).catch(() => {})
      } catch (e) {
        forgetJob(jobSlot)
        if (mounted.current) setAiError({ key, message: e.message, opts })
      } finally {
        if (mounted.current) setAi(null)
      }
    },
    [jobSlot, persist]
  )

  /** opts: { scope: 'outfit'|'plan', outfitId?, request? } */
  const askAi = useCallback(
    (opts) => {
      const key = opts.scope === 'outfit' ? opts.outfitId : 'plan'
      const params = buildImproveParams(tripRef.current, { ...opts, items: items.length ? items : undefined })
      setAsking(null)
      setAiError(null)
      setAi({ key, since: Date.now() })
      finishAi(
        runJob('improve', params, {
          timeoutMs: IMPROVE_JOB_TIMEOUT_MS,
          onStart: (jobId) => rememberJob(jobSlot, jobId, { key }),
          isCancelled: () => !mounted.current,
        }),
        key,
        opts
      )
    },
    [finishAi, items, jobSlot]
  )

  // On open: resume a suggestion request still running for this trip (tab switch / reload).
  useEffect(() => {
    const saved = recallJob(jobSlot)
    if (!saved) return
    const key = (saved.meta && saved.meta.key) || 'plan'
    setAi({ key, since: saved.at })
    finishAi(pollJob(saved.jobId, { timeoutMs: IMPROVE_JOB_TIMEOUT_MS, isCancelled: () => !mounted.current }), key, null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const accept = (s) => change((t) => applySuggestion(t, s))
  const ignore = (s) => change((t) => dropSuggestion(t, s.id))
  const dismissNote = (k) => change((t) => clearSuggestionNote(t, k))
  const retryAi = () => aiError && aiError.opts && askAi(aiError.opts)

  // ------------------------------------------------------------ edits
  const saveOutfit = async (draft) => {
    const next = upsertOutfit(tripRef.current, editor.dayIndex, draft) // throws for a full day → shown in the sheet
    await persist(next)
    setEditor(null)
  }

  const removeOne = (day, o) => {
    if (o.itemIds.length && !window.confirm(`Remove “${o.label}” from day ${day.index}?`)) return
    change((t) => removeOutfit(t, o.id))
  }

  const saveDays = () => {
    const { name, dayCount } = daysSheet
    const lost = outfitsLostBy(tripRef.current, dayCount)
    if (lost && !window.confirm(`Going down to ${plural(dayCount, 'day')} removes ${plural(lost, 'outfit')} from the last days. Continue?`)) return
    change((t) => ({ ...setDayCount(t, dayCount), name: name.trim() || t.name }))
    setDaysSheet(null)
  }

  const togglePacked = (id) =>
    change((t) => {
      const packed = { ...(t.packed || {}) }
      if (packed[id]) delete packed[id]
      else packed[id] = true
      return { ...t, packed }
    })

  const setLocked = (locked) => {
    setAsking(null)
    change((t) => ({ ...t, locked }))
    if (locked && typeof window !== 'undefined') window.scrollTo(0, 0)
  }

  const remove = async () => {
    if (!window.confirm(`Delete “${trip.name}”? This can't be undone.`)) return
    setDeleting(true)
    try {
      await deleteTrip(trip.id)
      forgetJob(jobSlot)
      onDeleted(trip.id)
    } catch (e) {
      setSaveError(e.message)
      setDeleting(false)
    }
  }

  const days = trip.days || []
  const locked = !!trip.locked
  const busy = !!ai
  const total = outfitCount(trip)
  const packing = useMemo(() => manualPackingList(trip, items), [trip, items])
  const picks = useMemo(() => items.filter((it) => (trip.packIds || []).some((id) => lc(id) === lc(it.id))), [trip.packIds, items])
  const editorDay = editor && days.find((d) => d.index === editor.dayIndex)
  const panelProps = { ai, aiError, trip, byId, urls, onAccept: accept, onIgnore: ignore, onRetry: retryAi, onDismissError: () => setAiError(null), onDismissNote: dismissNote }

  const lockedCard = (o) => {
    const ids = o.itemIds.filter((id) => byId[lc(id)])
    if (!ids.length) {
      return (
        <div className="tw-rounded-xl tw-border tw-border-dashed tw-border-stone-300 tw-px-4 tw-py-3">
          <p className="tw-m-0 tw-font-serif tw-text-lg tw-text-stone-900">{o.label}</p>
          <p className="tw-m-0 tw-text-sm tw-text-stone-500">Empty outfit</p>
        </div>
      )
    }
    const canPreview = ids.length <= PREVIEW_MAX_ITEMS
    return (
      <div className="tw-space-y-1">
        <WhenVisible>
          {(visible) => (
            <OutfitCard
              outfit={{ item_ids: ids.map((id) => byId[lc(id)].id), name: o.label, reason: '' }}
              itemsById={itemsById}
              urls={urls}
              onTryOn={canPreview ? (itemIds, photo) => setTryOn({ outfit: { name: o.label }, itemIds, photo }) : undefined}
              previewPhoto={visible && canPreview ? previewPhoto : undefined}
              previewRefresh={looksVersion}
            />
          )}
        </WhenVisible>
        {!canPreview && <p className="tw-m-0 tw-px-1 tw-text-xs tw-text-stone-500">Pictures work with up to {PREVIEW_MAX_ITEMS} pieces — this outfit has {ids.length}.</p>}
      </div>
    )
  }

  const editCard = (day, o) => {
    const pieces = o.itemIds.map((id) => byId[lc(id)]).filter(Boolean)
    const missing = o.itemIds.length - pieces.length
    return (
      <div className="tw-rounded-xl tw-border tw-border-solid tw-border-stone-200 tw-bg-white tw-p-3 tw-space-y-2.5">
        <div className="tw-flex tw-items-center tw-justify-between tw-gap-2">
          <p className="tw-m-0 tw-min-w-0 tw-truncate tw-font-serif tw-text-lg tw-text-stone-900">{o.label}</p>
          <span className="tw-shrink-0 tw-text-xs tw-text-stone-400">{plural(pieces.length, 'piece')}</span>
        </div>
        {pieces.length ? (
          <div className="tw-grid tw-grid-cols-5 tw-gap-1.5">
            {pieces.map((it) => (
              <span key={it.id} title={itemName(it)}>
                <Thumb item={it} urls={urls} className="tw-aspect-square tw-w-full" />
              </span>
            ))}
          </div>
        ) : (
          <p className="tw-m-0 tw-text-sm tw-text-stone-500">Empty outfit — tap Edit to add clothes.</p>
        )}
        {missing > 0 && <p className="tw-m-0 tw-text-xs tw-text-amber-700">{missing === 1 ? '1 piece was' : `${missing} pieces were`} removed from your closet.</p>}
        <div className="tw-flex tw-flex-wrap tw-gap-1.5">
          <button type="button" onClick={() => setEditor({ dayIndex: day.index, outfit: o })} className={`${BTN_SECONDARY} ${SMALL_BTN}`}>
            Edit
          </button>
          <button type="button" onClick={() => setAsking(asking === o.id ? null : o.id)} disabled={busy} className={`${BTN_SECONDARY} ${SMALL_BTN}`}>
            <span aria-hidden>✦</span> Improve
          </button>
          <button
            type="button"
            onClick={() => change((t) => duplicateOutfit(t, o.id))}
            disabled={day.outfits.length >= MAX_DAY_OUTFITS}
            className={`${BTN_GHOST} ${SMALL_BTN}`}
          >
            Duplicate
          </button>
          <button type="button" onClick={() => removeOne(day, o)} className={`${BTN_GHOST} ${SMALL_BTN} tw-text-rose-700`}>
            Remove
          </button>
        </div>
        {asking === o.id && (
          <AskBox
            id={`wd-ask-${o.id}`}
            placeholder="e.g. smarter for dinner, or more colour"
            onSubmit={(text) => askAi({ scope: 'outfit', outfitId: o.id, request: text })}
            onCancel={() => setAsking(null)}
          />
        )}
        <AiPanel k={o.id} {...panelProps} />
      </div>
    )
  }

  return (
    <div className="tw-space-y-6">
      <div>
        <button type="button" onClick={onBack} className={`${BTN_GHOST} -tw-ml-3 tw-px-3`}>
          ← Trips
        </button>
        <p className="tw-mt-1 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">
          My own plan · {plural(days.length, 'day')} · {plural(total, 'outfit')}
        </p>
        <h2 className="tw-m-0 tw-mt-1 tw-font-serif tw-text-[28px] tw-font-normal tw-leading-tight tw-text-stone-900">{trip.name}</h2>
        {!locked && (
          <div className="tw-mt-3 tw-flex tw-gap-2">
            <button type="button" onClick={() => setDaysSheet({ name: trip.name, dayCount: trip.dayCount })} className={`${BTN_SECONDARY} tw-flex-1`}>
              Edit days
            </button>
            <button type="button" onClick={() => setAsking(asking === 'plan' ? null : 'plan')} disabled={busy || !total} className={`${BTN_SECONDARY} tw-flex-1`}>
              <span aria-hidden>✦</span> Review my plan
            </button>
          </div>
        )}
      </div>

      <ErrorBanner message={saveError} onDismiss={() => setSaveError(null)} />

      {locked ? (
        <div className="tw-rounded-2xl tw-bg-stone-900 tw-p-4 tw-text-white tw-space-y-3">
          <div>
            <p className="tw-m-0 tw-font-serif tw-text-xl">
              <span aria-hidden>🔒</span> Plan locked
            </p>
            <p className="tw-m-0 tw-mt-1 tw-text-sm tw-leading-relaxed tw-text-stone-300">Here&apos;s a quick preview of you in each outfit. Tap a picture for the full look.</p>
          </div>
          <button
            type="button"
            onClick={() => setLocked(false)}
            className="tw-inline-flex tw-min-h-[40px] tw-items-center tw-justify-center tw-m-0 tw-px-4 tw-rounded-xl tw-border tw-border-solid tw-border-white/30 focus:tw-border-white/30 tw-bg-white/10 active:tw-bg-white/20 tw-text-sm tw-font-medium tw-text-white tw-cursor-pointer"
          >
            Unlock to edit
          </button>
        </div>
      ) : (
        <>
          {asking === 'plan' && (
            <AskBox
              id="wd-ask-plan"
              placeholder="e.g. day 3 is a wedding; I want fewer repeats of the jeans"
              onSubmit={(text) => askAi({ scope: 'plan', request: text })}
              onCancel={() => setAsking(null)}
            />
          )}
          <AiPanel k="plan" {...panelProps} />
        </>
      )}

      {locked && <PhotoSwitch ownerPhotos={ownerPhotos} previewPhoto={previewPhoto} onChoose={choosePhotoPref} id="wd-manual-preview-photo" />}

      {!locked && (
        <section className={`${CARD} tw-p-4 tw-space-y-3`} aria-label="What I'm packing">
          <div className="tw-flex tw-items-start tw-justify-between tw-gap-3">
            <div className="tw-min-w-0">
              <h3 className="tw-m-0 tw-font-serif tw-text-lg tw-font-normal">What I&apos;m packing ({picks.length})</h3>
              <p className="tw-m-0 tw-mt-0.5 tw-text-sm tw-text-stone-500">You build each outfit from these.</p>
            </div>
            <button
              type="button"
              onClick={() => setPackDraft(picks.map((it) => it.id))}
              disabled={!items.length}
              className={`${picks.length ? BTN_SECONDARY : BTN_PRIMARY} tw-min-h-[40px] tw-shrink-0 tw-px-3 tw-text-sm`}
            >
              {picks.length ? 'Change' : 'Pick clothes'}
            </button>
          </div>
          {picks.length > 0 && (
            <div className="tw-flex tw-gap-1.5 tw-overflow-x-auto tw-pb-1">
              {picks.map((it) => (
                <Thumb key={it.id} item={it} urls={urls} />
              ))}
            </div>
          )}
        </section>
      )}

      {itemsLoading && !items.length ? (
        <div className="tw-flex tw-justify-center tw-py-10">
          <Spinner className="tw-w-7 tw-h-7" />
        </div>
      ) : (
        <section className="tw-space-y-4">
          <SectionTitle>Day by day</SectionTitle>
          {days.map((d) => (
            <article key={d.index} className={`${CARD} tw-p-3 tw-space-y-3`}>
              <div className="tw-px-1 tw-pt-1">
                <p className="tw-m-0 tw-font-serif tw-text-lg tw-leading-tight">Day {d.index}</p>
                {locked ? (
                  d.note && <p className="tw-m-0 tw-mt-0.5 tw-text-sm tw-text-stone-600">{d.note}</p>
                ) : (
                  <div className="tw-mt-2">
                    <DayNote day={d} onSave={(note) => change((t) => setDayNote(t, d.index, note))} />
                  </div>
                )}
              </div>

              {d.outfits.length === 0 && (
                <p className="tw-m-0 tw-rounded-xl tw-border tw-border-dashed tw-border-stone-300 tw-px-4 tw-py-3 tw-text-center tw-text-sm tw-text-stone-500">
                  No outfits yet.
                </p>
              )}
              {d.outfits.map((o) => (
                <div key={o.id}>{locked ? lockedCard(o) : editCard(d, o)}</div>
              ))}

              {!locked && (
                <button
                  type="button"
                  onClick={() => setEditor({ dayIndex: d.index, outfit: null })}
                  disabled={d.outfits.length >= MAX_DAY_OUTFITS}
                  className={`${BTN_SECONDARY} tw-w-full tw-border-dashed`}
                >
                  {d.outfits.length >= MAX_DAY_OUTFITS ? `${MAX_DAY_OUTFITS} outfits is the most for one day` : '+ Add outfit'}
                </button>
              )}
            </article>
          ))}
        </section>
      )}

      {!locked && total > 0 && (
        <button type="button" onClick={() => setLocked(true)} disabled={busy} className={`${BTN_PRIMARY} tw-w-full`}>
          <span aria-hidden>🔒</span> Lock plan &amp; preview
        </button>
      )}
      {!locked && total === 0 && <Notice>Add outfits to your days, then lock the plan to see a quick preview of each one.</Notice>}

      <section>
        <SectionTitle right={packing.total > 0 && <span className="tw-text-sm tw-text-stone-500">{packing.packedCount}/{packing.total} packed</span>}>Packing list</SectionTitle>
        {packing.total === 0 ? (
          <p className="tw-m-0 tw-text-sm tw-text-stone-500">Your packing list appears once your outfits have clothes in them.</p>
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
                        <Thumb item={e.item} urls={urls} className="tw-h-11 tw-w-11" />
                        <span className="tw-min-w-0 tw-flex-1">
                          <span className={`tw-block tw-text-sm tw-capitalize ${e.packed ? 'tw-text-stone-400 tw-line-through' : 'tw-text-stone-800'}`}>
                            {e.item ? itemName(e.item) : 'Removed from closet'}
                          </span>
                          <span className="tw-block tw-truncate tw-text-xs tw-text-stone-400">{usesText(e.uses)}</span>
                        </span>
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
        <section aria-label="Packed but not in any outfit">
          <p className="tw-m-0 tw-mb-1 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">Picked but not in any outfit</p>
          <ul className="tw-m-0 tw-flex tw-list-none tw-flex-wrap tw-gap-2 tw-p-0">
            {packing.unused.map((u) => (
              <li key={u.id} className="tw-flex tw-items-center tw-gap-2 tw-rounded-full tw-border tw-border-solid tw-border-stone-200 tw-bg-white tw-py-1 tw-pl-1 tw-pr-3">
                <Thumb item={u.item} urls={urls} className="tw-h-7 tw-w-7 tw-rounded-full" />
                <span className="tw-text-xs tw-capitalize tw-text-stone-600">{itemName(u.item)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <button type="button" onClick={remove} disabled={deleting} className={`${BTN_DANGER} tw-w-full`}>
        {deleting ? <Spinner className="tw-w-4 tw-h-4" /> : null}
        Delete trip
      </button>

      {editor && editorDay && (
        <ManualOutfitEditor
          day={editorDay}
          outfit={editor.outfit}
          packIds={trip.packIds}
          items={items}
          urls={urls}
          onClose={() => setEditor(null)}
          onSave={saveOutfit}
        />
      )}
      {daysSheet && (
        <Sheet label="Edit days" onClose={() => setDaysSheet(null)}>
          <div className="tw-space-y-5 tw-pb-2">
            <h3 className="tw-m-0 tw-font-serif tw-text-xl tw-font-normal">Edit days</h3>
            <div>
              <label htmlFor="wd-manual-rename" className={LABEL}>
                Trip name
              </label>
              <input
                id="wd-manual-rename"
                type="text"
                value={daysSheet.name}
                maxLength={80}
                onChange={(e) => setDaysSheet({ ...daysSheet, name: e.target.value })}
                className={INPUT}
                style={INPUT_STYLE}
              />
            </div>
            <div>
              <p className={LABEL}>Number of days</p>
              <DayStepper value={daysSheet.dayCount} onChange={(n) => setDaysSheet({ ...daysSheet, dayCount: n })} />
              {outfitsLostBy(trip, daysSheet.dayCount) > 0 && (
                <p className="tw-m-0 tw-mt-2 tw-text-sm tw-text-amber-700">
                  This removes {plural(outfitsLostBy(trip, daysSheet.dayCount), 'outfit')} from the last days.
                </p>
              )}
            </div>
            <div className="tw-flex tw-gap-3">
              <button type="button" onClick={() => setDaysSheet(null)} className={BTN_SECONDARY}>
                Cancel
              </button>
              <button type="button" onClick={saveDays} disabled={!daysSheet.name.trim()} className={`${BTN_PRIMARY} tw-flex-1`}>
                Save
              </button>
            </div>
          </div>
        </Sheet>
      )}
      {packDraft && (
        <Sheet label="What I'm packing" onClose={() => setPackDraft(null)}>
          <div className="tw-space-y-4">
            <div>
              <h3 className="tw-m-0 tw-font-serif tw-text-xl tw-font-normal">What I&apos;m packing</h3>
              <p className="tw-m-0 tw-mt-1 tw-text-sm tw-text-stone-500">Saving doesn&apos;t change your outfits.</p>
            </div>
            <PackPicker items={items} urls={urls} selected={packDraft} onChange={setPackDraft} countsOnly />
            <div className="tw-sticky tw-bottom-0 tw-flex tw-gap-3 tw-bg-stone-50 tw-py-3">
              <button type="button" onClick={() => setPackDraft(null)} className={BTN_SECONDARY}>
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const ids = packDraft
                  change((t) => ({ ...t, packIds: ids }))
                  setPackDraft(null)
                }}
                className={`${BTN_PRIMARY} tw-flex-1`}
              >
                Save {plural(packDraft.length, 'piece')}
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
