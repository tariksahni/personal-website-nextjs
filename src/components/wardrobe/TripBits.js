// Small shared pieces for the Trips screens (wizard, trip view, day editor).
import { useEffect, useRef, useState } from 'react'
import { weatherLabel } from 'Lib/wardrobe/weather'
import { BTN_GHOST } from './ui'

// Dark text on white, set inline so global/iOS autofill styles can't make it invisible (incl. date inputs).
export const INPUT_STYLE = { color: '#1c1917', WebkitTextFillColor: '#1c1917', backgroundColor: '#fff' }

/** "☀️ 12–19°C · 💧 30% · Forecast" or "Weather unavailable". */
export function WeatherLine({ weather, className = '' }) {
  if (!weather) return <span className={`tw-text-sm tw-text-stone-400 ${className}`}>Weather unavailable</span>
  const { emoji, text } = weatherLabel(weather.code)
  const t = (x) => (typeof x === 'number' ? Math.round(x) : '–')
  return (
    <span className={`tw-inline-flex tw-flex-wrap tw-items-center tw-gap-x-2 tw-gap-y-1 tw-text-sm tw-text-stone-700 ${className}`}>
      <span title={text}>
        <span aria-hidden>{emoji}</span> {t(weather.min)}–{t(weather.max)}°C
      </span>
      {typeof weather.rainPct === 'number' && (
        <span className="tw-text-stone-500">
          <span aria-hidden>💧</span> {Math.round(weather.rainPct)}%
        </span>
      )}
      <SourceBadge source={weather.source} />
    </span>
  )
}

export function SourceBadge({ source }) {
  if (!source) return null
  const forecast = source === 'forecast'
  return (
    <span
      title={forecast ? 'Real forecast' : 'Typical weather for these dates (average of past years)'}
      className={`tw-rounded-full tw-px-2 tw-py-0.5 tw-text-[10px] tw-font-semibold tw-uppercase tw-tracking-wide ${
        forecast ? 'tw-bg-sky-100 tw-text-sky-800' : 'tw-bg-stone-200 tw-text-stone-600'
      }`}
    >
      {forecast ? 'Forecast' : 'Typical'}
    </span>
  )
}

/** Small selectable pill. */
export function Chip({ on, onClick, children, disabled }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={on}
      className={`tw-m-0 tw-min-h-[36px] tw-px-3 tw-rounded-full tw-border tw-border-solid tw-text-sm tw-font-medium tw-cursor-pointer disabled:tw-opacity-50 disabled:tw-cursor-not-allowed ${
        on
          ? 'tw-border-stone-900 focus:tw-border-stone-900 tw-bg-stone-900 active:tw-bg-stone-700 tw-text-white'
          : 'tw-border-stone-300 focus:tw-border-stone-300 tw-bg-white active:tw-bg-stone-100 tw-text-stone-700'
      }`}
    >
      {children}
    </button>
  )
}

/** Label + iOS-style switch, full-width tap target. */
export function Toggle({ on, onChange, label, disabled }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className="tw-flex tw-w-full tw-min-h-[44px] tw-items-center tw-justify-between tw-m-0 tw-px-1 tw-py-0 tw-border-0 tw-bg-transparent active:tw-bg-transparent focus:tw-border-0 tw-text-left tw-cursor-pointer disabled:tw-opacity-50"
    >
      <span className="tw-text-[15px] tw-text-stone-800">{label}</span>
      <span aria-hidden className={`tw-relative tw-inline-block tw-h-7 tw-w-12 tw-shrink-0 tw-rounded-full tw-transition-colors ${on ? 'tw-bg-stone-900' : 'tw-bg-stone-300'}`}>
        <span className={`tw-absolute tw-top-0.5 tw-h-6 tw-w-6 tw-rounded-full tw-bg-white tw-shadow tw-transition-all ${on ? 'tw-left-[22px]' : 'tw-left-0.5'}`} />
      </span>
    </button>
  )
}

/** Bottom sheet (same look as the item editor). `locked` disables closing (e.g. while saving). */
export function Sheet({ label, onClose, locked, children }) {
  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (e) => {
      if (e.key === 'Escape' && !locked) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prev
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose, locked])
  return (
    <div className="wardrobe-root tw-fixed tw-inset-0 tw-z-50 tw-flex tw-items-end tw-justify-center" role="dialog" aria-modal="true" aria-label={label}>
      <div className="tw-absolute tw-inset-0 tw-bg-stone-900/50" onClick={locked ? undefined : onClose} />
      <div
        className="tw-relative tw-w-full tw-max-w-md tw-max-h-[92vh] tw-overflow-y-auto tw-rounded-t-3xl tw-bg-stone-50 tw-text-stone-900 tw-shadow-2xl"
        style={{ paddingBottom: 'calc(16px + env(safe-area-inset-bottom))' }}
      >
        <div className="tw-sticky tw-top-0 tw-z-10 tw-flex tw-items-center tw-justify-between tw-bg-stone-50/95 tw-px-4 tw-pt-2 tw-pb-1 tw-backdrop-blur">
          <span className="tw-w-11" />
          <span className="tw-h-1 tw-w-10 tw-rounded-full tw-bg-stone-300" />
          <button type="button" aria-label="Close" onClick={onClose} disabled={locked} className={`${BTN_GHOST} tw-w-11 tw-px-0 tw-text-2xl`}>
            ×
          </button>
        </div>
        <div className="tw-px-4">{children}</div>
      </div>
    </div>
  )
}

/** Renders children(visible) — visible turns true once the box comes near the screen (and stays true). */
export function WhenVisible({ children }) {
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
