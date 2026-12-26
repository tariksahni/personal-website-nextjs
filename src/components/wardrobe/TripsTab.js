import { useCallback, useEffect, useMemo, useState } from 'react'
import { flagEmoji } from 'Lib/wardrobe/weather'
import { deleteTrip, listTrips } from 'Lib/wardrobe/trips'
import { fmtRange, tempRange, unplannedDates } from 'Lib/wardrobe/tripPlan'
import TripWizard from './TripWizard'
import TripView from './TripView'
import { BTN_PRIMARY, BTN_GHOST, CARD, Spinner, ErrorBanner } from './ui'

const OPEN_KEY = 'wardrobe.openTrip'

function rememberOpen(id) {
  try {
    if (id) window.sessionStorage.setItem(OPEN_KEY, id)
    else window.sessionStorage.removeItem(OPEN_KEY)
  } catch (e) {
    // storage unavailable
  }
}

function recallOpen() {
  try {
    return window.sessionStorage.getItem(OPEN_KEY)
  } catch (e) {
    return null
  }
}

/** Trips: list of saved trips → new/edit trip wizard → one trip's plan. */
export default function TripsTab({ items, urls, itemsLoading, onGoToMe }) {
  const [trips, setTrips] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [mode, setMode] = useState({ view: 'list' }) // list | wizard { trip? } | trip { trip, autoPlan, packChanged }
  const [deleting, setDeleting] = useState(null)

  const itemsById = useMemo(() => {
    const m = {}
    items.forEach((it) => {
      m[it.id] = it
    })
    return m
  }, [items])
  const closetReady = items.some((it) => it.category === 'top') && items.some((it) => it.category === 'bottom')

  const load = useCallback((reopen = false) => {
    setLoading(true)
    setError(null)
    listTrips()
      .then((list) => {
        setTrips(list)
        // Re-open the trip that was open before switching tabs (so a running plan resumes).
        const openId = reopen ? recallOpen() : null
        const t = openId && list.find((x) => x.id === openId)
        if (t) setMode({ view: 'trip', trip: t, autoPlan: false })
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => {
    load(true)
  }, [load])

  const scrollTop = () => {
    if (typeof window !== 'undefined') window.scrollTo(0, 0)
  }
  const openTrip = (trip, autoPlan = false, packChanged = false) => {
    rememberOpen(trip.id)
    setMode({ view: 'trip', trip, autoPlan, packChanged })
    scrollTop()
  }
  const backToList = () => {
    rememberOpen(null)
    setMode({ view: 'list' })
    load()
    scrollTop()
  }

  const remove = async (trip) => {
    if (!window.confirm(`Delete “${trip.name}”? This can't be undone.`)) return
    setDeleting(trip.id)
    try {
      await deleteTrip(trip.id)
      setTrips((ts) => ts.filter((t) => t.id !== trip.id))
    } catch (e) {
      setError(e.message)
    } finally {
      setDeleting(null)
    }
  }

  if (mode.view === 'wizard') {
    return (
      <TripWizard
        initialTrip={mode.trip || null}
        items={items}
        urls={urls}
        closetReady={closetReady}
        onCancel={() => (mode.trip ? openTrip(mode.trip) : backToList())}
        onDone={(saved, { plan, packChanged }) => openTrip(saved, plan, packChanged)}
      />
    )
  }

  if (mode.view === 'trip') {
    return (
      <TripView
        key={`${mode.trip.id}-${mode.trip.updatedAt || ''}`}
        initialTrip={mode.trip}
        autoPlan={mode.autoPlan}
        offerReplan={!!mode.packChanged}
        items={items}
        itemsById={itemsById}
        urls={urls}
        itemsLoading={itemsLoading}
        closetReady={closetReady}
        onBack={backToList}
        onEdit={(trip) => {
          setMode({ view: 'wizard', trip })
          scrollTop()
        }}
        onDeleted={backToList}
        onGoToMe={onGoToMe}
      />
    )
  }

  return (
    <div className="tw-space-y-6">
      <div>
        <p className="tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">Travel</p>
        <h2 className="tw-m-0 tw-mt-1 tw-font-serif tw-text-[28px] tw-font-normal tw-leading-tight tw-text-stone-900">Trips</h2>
        <p className="tw-m-0 tw-mt-1 tw-text-sm tw-leading-relaxed tw-text-stone-500">
          Plan what to wear on a trip: weather for each day, an outfit per day from your closet, and a packing list.
        </p>
      </div>

      <button
        type="button"
        onClick={() => {
          setMode({ view: 'wizard' })
          scrollTop()
        }}
        className={`${BTN_PRIMARY} tw-w-full`}
      >
        <span aria-hidden>✈️</span> New trip
      </button>

      {error && <ErrorBanner message={error} onRetry={() => load()} />}

      {loading ? (
        <div className="tw-flex tw-justify-center tw-py-10">
          <Spinner className="tw-w-7 tw-h-7" />
        </div>
      ) : trips.length === 0 && !error ? (
        <div className="tw-rounded-2xl tw-border tw-border-dashed tw-border-stone-300 tw-px-5 tw-py-6 tw-text-center">
          <p className="tw-m-0 tw-font-serif tw-text-lg tw-text-stone-900">No trips yet</p>
          <p className="tw-m-0 tw-mt-1.5 tw-text-sm tw-leading-relaxed tw-text-stone-500">Add your first trip — pick a country, the cities and dates.</p>
        </div>
      ) : (
        <ul className="tw-m-0 tw-list-none tw-space-y-3 tw-p-0">
          {trips.map((t) => {
            const days = t.days || []
            const planned = days.length - unplannedDates(t).length
            const temps = tempRange(days)
            return (
              <li key={t.id} className={`${CARD} tw-flex tw-items-stretch tw-overflow-hidden`}>
                <button
                  type="button"
                  onClick={() => openTrip(t)}
                  className="tw-flex tw-min-w-0 tw-flex-1 tw-items-start tw-gap-3 tw-m-0 tw-px-4 tw-py-3.5 tw-border-0 tw-bg-white active:tw-bg-stone-50 focus:tw-border-0 tw-text-left tw-cursor-pointer"
                >
                  <span aria-hidden className="tw-text-2xl tw-leading-none tw-pt-0.5">{flagEmoji(t.countryCode)}</span>
                  <span className="tw-min-w-0 tw-flex-1">
                    <span className="tw-block tw-truncate tw-font-serif tw-text-lg tw-leading-tight tw-text-stone-900">{t.name}</span>
                    <span className="tw-block tw-text-sm tw-text-stone-600">
                      {fmtRange(days[0] && days[0].date, days.length ? days[days.length - 1].date : null)} · {days.length} day{days.length === 1 ? '' : 's'}
                    </span>
                    <span className="tw-block tw-truncate tw-text-sm tw-text-stone-500">
                      {(t.legs || []).map((l) => l.city).join(' → ')}
                      {temps ? ` · ${temps}` : ''}
                    </span>
                    <span className={`tw-mt-1 tw-block tw-text-xs ${planned === days.length && days.length ? 'tw-text-emerald-700' : 'tw-text-stone-400'}`}>
                      {planned === days.length && days.length ? '✓ Outfits planned' : planned ? `${planned} of ${days.length} days planned` : 'No outfits yet'}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => remove(t)}
                  disabled={deleting === t.id}
                  aria-label={`Delete ${t.name}`}
                  className={`${BTN_GHOST} tw-rounded-none tw-px-3 tw-text-sm tw-text-stone-400`}
                >
                  {deleting === t.id ? <Spinner className="tw-w-4 tw-h-4" /> : 'Delete'}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
