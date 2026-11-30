import { useEffect, useRef, useState } from 'react'
import { cachedLook, generateLook, getCardLook, tryOnKey } from 'Lib/wardrobe/tryon'
import { Spinner } from './ui'

const BOX =
  'tw-relative tw-block tw-w-24 tw-shrink-0 tw-aspect-[2/3] tw-m-0 tw-p-0 tw-overflow-hidden tw-rounded-xl tw-border-0 focus:tw-border-0 tw-bg-stone-100 active:tw-bg-stone-100 tw-text-left'

/** Seconds since `since` (ms), ticking every second while shown. */
function Elapsed({ since }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  return <>{Math.max(0, Math.round((now - since) / 1000))}s</>
}

/**
 * Small "you wearing this outfit" picture on an outfit card, for one owner photo:
 *   full look (cached) → preview → in-flight generation (resumes polling) → starts a preview.
 * Previews ({key}-pv) are quick, medium quality and unreviewed; tapping opens the full try-on.
 * A failure shows a message and a retry button (never retried automatically).
 * photo = 1 | 2, or null when the owner has no photo (shows a hint, generates nothing).
 */
export default function OutfitPreview({ itemIds, photo, refreshKey, onOpen }) {
  const [state, setState] = useState({ phase: 'checking' }) // checking | image | working | error
  const [retry, setRetry] = useState(0)
  const idsKey = (itemIds || []).slice().sort().join(',')
  const retryRef = useRef(0)

  useEffect(() => {
    if (!photo || !idsKey) return undefined
    let cancelled = false
    const isCancelled = () => cancelled
    const ids = idsKey.split(',')
    const set = (v) => {
      if (!cancelled) setState(v)
    }
    const forced = retry !== retryRef.current // retry button: start a preview even if one failed before
    retryRef.current = retry

    const follow = async (preview, resumeOnly, since) => {
      set({ phase: 'working', since, full: !preview })
      const look = await generateLook({ itemIds: ids, photo, preview, resumeOnly, isCancelled })
      if (look) set({ phase: 'image', look, full: !preview })
    }

    ;(async () => {
      // A full look already seen this session shows instantly (no listing).
      const fullKey = await tryOnKey(ids, photo)
      const hit = cachedLook(fullKey) || cachedLook(`${fullKey}-pv`)
      if (hit) set({ phase: 'image', look: hit, full: hit.key === fullKey })
      if (hit && hit.key === fullKey) return

      const s = await getCardLook(ids, photo)
      if (cancelled) return
      if (s.full) return set({ phase: 'image', look: s.full, full: true })
      if (s.preview) {
        set({ phase: 'image', look: s.preview, full: false })
        // A full look is being made (e.g. the try-on sheet was closed mid-way): keep it going, then swap it in.
        if (s.fullPending) {
          const full = await generateLook({ itemIds: ids, photo, resumeOnly: true, isCancelled }).catch(() => null)
          if (full) set({ phase: 'image', look: full, full: true })
        }
        return
      }
      if (s.fullPending) return follow(false, true, s.fullPending)
      if (s.previewPending) return follow(true, true, s.previewPending)
      if (s.previewError && !forced) return set({ phase: 'error', error: s.previewError })
      return follow(true, false, Date.now())
    })().catch((e) => set({ phase: 'error', error: (e && e.message) || 'The preview failed.' }))

    return () => {
      cancelled = true
    }
  }, [idsKey, photo, refreshKey, retry])

  if (!photo) {
    return (
      <div className="tw-flex tw-w-24 tw-shrink-0 tw-aspect-[2/3] tw-items-center tw-justify-center tw-rounded-xl tw-border tw-border-dashed tw-border-stone-300 tw-p-2 tw-text-center tw-text-[11px] tw-leading-snug tw-text-stone-500">
        Add your photo in Me to see outfits on you
      </div>
    )
  }

  if (state.phase === 'error') {
    return (
      <div className="tw-flex tw-w-24 tw-shrink-0 tw-aspect-[2/3] tw-flex-col tw-items-center tw-justify-center tw-gap-2 tw-rounded-xl tw-bg-rose-50 tw-p-2 tw-text-center">
        <p className="tw-m-0 tw-text-[11px] tw-leading-snug tw-text-rose-700 tw-line-clamp-4" title={state.error}>
          {state.error}
        </p>
        <button
          type="button"
          onClick={() => setRetry((n) => n + 1)}
          className="tw-m-0 tw-min-h-[32px] tw-px-3 tw-rounded-full tw-border tw-border-solid tw-border-rose-200 focus:tw-border-rose-200 tw-bg-white active:tw-bg-rose-100 tw-text-xs tw-font-medium tw-text-rose-700 tw-cursor-pointer"
        >
          Retry
        </button>
      </div>
    )
  }

  const image = state.phase === 'image' && state.look && state.look.url
  return (
    <button type="button" onClick={() => onOpen(photo)} aria-label={`See yourself in this outfit (Photo ${photo})`} className={`${BOX} tw-cursor-pointer`}>
      {image && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={state.look.url} alt="" className="tw-absolute tw-inset-0 tw-w-full tw-h-full tw-object-cover" />
      )}
      {state.phase === 'working' && (
        <span className="tw-absolute tw-inset-0 tw-flex tw-flex-col tw-items-center tw-justify-center tw-gap-1.5 tw-p-2 tw-text-center">
          <Spinner className="tw-w-5 tw-h-5" />
          <span className="tw-text-[11px] tw-leading-snug tw-text-stone-600">
            {state.full ? 'Making your look…' : 'Making your preview…'}
          </span>
          <span className="tw-text-[11px] tw-tabular-nums tw-text-stone-400">
            <Elapsed since={state.since} />
          </span>
        </span>
      )}
      {state.phase === 'checking' && (
        <span className="tw-absolute tw-inset-0 tw-flex tw-items-center tw-justify-center">
          <Spinner className="tw-w-4 tw-h-4" />
        </span>
      )}
      {image && (
        <span className="tw-absolute tw-left-1 tw-bottom-1 tw-rounded-full tw-bg-black/55 tw-px-1.5 tw-py-0.5 tw-text-[10px] tw-font-medium tw-leading-tight tw-text-white">
          {state.full ? `Photo ${photo}` : 'Preview'}
        </span>
      )}
    </button>
  )
}
