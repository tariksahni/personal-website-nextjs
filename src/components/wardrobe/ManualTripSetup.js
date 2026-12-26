// "My own plan" — new trip setup: name + number of days, then "Pick what you're packing". No country / weather.
import { useState } from 'react'
import { saveTrip } from 'Lib/wardrobe/trips'
import { MAX_MANUAL_DAYS, clampDays, newManualTrip } from 'Lib/wardrobe/manualTrip'
import PackPicker from './PackPicker'
import { INPUT_STYLE } from './TripBits'
import { BTN_PRIMARY, BTN_SECONDARY, BTN_GHOST, INPUT, LABEL, CARD, Spinner, ErrorBanner } from './ui'

const STEP_BTN = `${BTN_SECONDARY} tw-h-12 tw-w-12 tw-min-h-0 tw-px-0 tw-text-2xl`

/** Number stepper (−  N days  +), 1..30. */
export function DayStepper({ value, onChange, min = 1 }) {
  return (
    <div className="tw-flex tw-items-center tw-gap-3">
      <button type="button" aria-label="One day less" onClick={() => onChange(clampDays(value - 1))} disabled={value <= min} className={STEP_BTN}>
        −
      </button>
      <div className="tw-flex-1 tw-text-center" aria-live="polite">
        <span className="tw-font-serif tw-text-3xl tw-tabular-nums tw-text-stone-900">{value}</span>
        <span className="tw-ml-1.5 tw-text-sm tw-text-stone-500">day{value === 1 ? '' : 's'}</span>
      </div>
      <button type="button" aria-label="One more day" onClick={() => onChange(clampDays(value + 1))} disabled={value >= MAX_MANUAL_DAYS} className={STEP_BTN}>
        +
      </button>
    </div>
  )
}

/** onCancel(); onDone(savedTrip). */
export default function ManualTripSetup({ items, urls, itemsLoading, onCancel, onDone }) {
  const [step, setStep] = useState(1)
  const [name, setName] = useState('My trip')
  const [dayCount, setDayCount] = useState(3)
  const [packIds, setPackIds] = useState([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const saved = await saveTrip(newManualTrip({ name, dayCount, packIds }))
      onDone(saved)
    } catch (e) {
      setError(e.message)
      setSaving(false)
    }
  }

  return (
    <div className="tw-space-y-6">
      <div>
        <button type="button" onClick={step === 1 ? onCancel : () => setStep(1)} disabled={saving} className={`${BTN_GHOST} -tw-ml-3 tw-px-3`}>
          ← {step === 1 ? 'Trips' : 'Back'}
        </button>
        <p className="tw-mt-1 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">My own plan · Step {step} of 2</p>
        <h2 className="tw-m-0 tw-mt-1 tw-font-serif tw-text-[28px] tw-font-normal tw-leading-tight tw-text-stone-900">
          {step === 1 ? 'Your trip' : "Pick what you're packing"}
        </h2>
        <p className="tw-m-0 tw-mt-1 tw-text-sm tw-leading-relaxed tw-text-stone-500">
          {step === 1
            ? 'You choose every outfit, day by day. The AI only suggests ideas you can accept or ignore.'
            : 'You build each outfit from these. You can still add anything from your closet later.'}
        </p>
        <div className="tw-mt-3 tw-flex tw-gap-1.5" aria-hidden>
          {[1, 2].map((s) => (
            <span key={s} className={`tw-h-1 tw-flex-1 tw-rounded-full ${s <= step ? 'tw-bg-stone-900' : 'tw-bg-stone-200'}`} />
          ))}
        </div>
      </div>

      {step === 1 ? (
        <>
          <div className={`${CARD} tw-space-y-5 tw-p-4`}>
            <div>
              <label htmlFor="wd-manual-name" className={LABEL}>
                Trip name
              </label>
              <input
                id="wd-manual-name"
                type="text"
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
                onFocus={(e) => e.target.select()}
                className={INPUT}
                style={INPUT_STYLE}
              />
            </div>
            <div>
              <p className={LABEL}>Number of days</p>
              <DayStepper value={dayCount} onChange={setDayCount} />
            </div>
          </div>
          <button type="button" onClick={() => setStep(2)} disabled={!name.trim()} className={`${BTN_PRIMARY} tw-w-full`}>
            Next: pick clothes
          </button>
        </>
      ) : (
        <>
          {itemsLoading && !items.length ? (
            <div className="tw-flex tw-justify-center tw-py-10">
              <Spinner className="tw-w-7 tw-h-7" />
            </div>
          ) : (
            <PackPicker items={items} urls={urls} selected={packIds} onChange={setPackIds} countsOnly />
          )}
          <ErrorBanner message={error} onDismiss={() => setError(null)} />
          <div className="tw-sticky tw-bottom-0 tw-bg-stone-50 tw-py-3" style={{ paddingBottom: 'calc(12px + env(safe-area-inset-bottom))' }}>
            <button type="button" onClick={save} disabled={saving} className={`${BTN_PRIMARY} tw-w-full`}>
              {saving ? <Spinner light className="tw-w-4 tw-h-4" /> : null}
              {packIds.length ? `Save trip · ${packIds.length} piece${packIds.length === 1 ? '' : 's'}` : 'Save trip (pick clothes later)'}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
