// Which owner photo (Photo 1 / Photo 2) outfit-card pictures are shown on. Shared by Today and Trips;
// the choice is remembered on this device (localStorage `wardrobe.previewPhoto`).
import { useEffect, useState } from 'react'
import { PHOTO_SLOTS, getOwnerPhotos } from 'Lib/wardrobe/tryon'

const PREVIEW_PHOTO_KEY = 'wardrobe.previewPhoto'

/**
 * → { ownerPhotos, previewPhoto, choosePhotoPref, looksVersion, bumpLooks }
 * previewPhoto: undefined = still checking (no picture yet); null = no owner photo (cards show a hint); else 1 | 2.
 * looksVersion: bump (bumpLooks) when the try-on sheet closes so cards re-check their picture.
 */
export function usePreviewPhoto() {
  const [photoPref, setPhotoPref] = useState(1)
  const [ownerPhotos, setOwnerPhotos] = useState(null) // { 1: bool, 2: bool } once checked
  const [looksVersion, setLooksVersion] = useState(0)
  useEffect(() => {
    try {
      if (window.localStorage.getItem(PREVIEW_PHOTO_KEY) === '2') setPhotoPref(2)
    } catch (e) {
      // storage unavailable
    }
    let cancelled = false
    getOwnerPhotos()
      .then((ph) => {
        if (!cancelled) setOwnerPhotos({ 1: !!ph[1], 2: !!ph[2] })
      })
      .catch(() => {
        // unknown: cards show no picture rather than a wrong hint
      })
    return () => {
      cancelled = true
    }
  }, [])
  const choosePhotoPref = (slot) => {
    setPhotoPref(slot)
    try {
      window.localStorage.setItem(PREVIEW_PHOTO_KEY, String(slot))
    } catch (e) {
      // storage unavailable
    }
  }
  let previewPhoto
  if (ownerPhotos) {
    const other = photoPref === 2 ? 1 : 2
    previewPhoto = ownerPhotos[photoPref] ? photoPref : ownerPhotos[other] ? other : null
  }
  const bumpLooks = () => setLooksVersion((v) => v + 1)
  return { ownerPhotos, previewPhoto, choosePhotoPref, looksVersion, bumpLooks }
}

/** "Pictures on [Photo 1 | Photo 2]" switch; renders nothing until the owner has at least one photo. */
export function PhotoSwitch({ ownerPhotos, previewPhoto, onChoose, id = 'wd-preview-photo' }) {
  if (!ownerPhotos || !(ownerPhotos[1] || ownerPhotos[2])) return null
  return (
    <div className="tw-flex tw-min-h-[44px] tw-items-center tw-justify-between tw-gap-3 tw-px-1">
      <span id={id} className="tw-text-[15px] tw-text-stone-800">
        Pictures on
      </span>
      <div role="radiogroup" aria-labelledby={id} className="tw-flex tw-gap-1 tw-rounded-full tw-bg-stone-200/70 tw-p-1">
        {PHOTO_SLOTS.map((slot) => (
          <button
            key={slot}
            type="button"
            role="radio"
            aria-checked={previewPhoto === slot}
            disabled={!ownerPhotos[slot]}
            title={ownerPhotos[slot] ? undefined : `Add Photo ${slot} in Me first`}
            onClick={() => onChoose(slot)}
            className={`tw-m-0 tw-min-h-[32px] tw-px-3 tw-rounded-full tw-border-0 focus:tw-border-0 tw-text-sm tw-font-medium tw-cursor-pointer disabled:tw-cursor-not-allowed disabled:tw-opacity-40 ${
              previewPhoto === slot ? 'tw-bg-white tw-text-stone-900 tw-shadow-sm' : 'tw-bg-transparent tw-text-stone-500'
            }`}
          >
            Photo {slot}
          </button>
        ))}
      </div>
    </div>
  )
}
