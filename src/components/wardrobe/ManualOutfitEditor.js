// "My own plan": build / edit one outfit — name (quick-pick chips) + tap pieces from what I'm packing
// ("Show whole closet" for the rest). Anything can repeat; the only limit is 10 pieces.
import { useMemo, useState } from 'react'
import { LABEL_CHIPS, MAX_LABEL, MAX_OUTFIT_ITEMS, defaultOutfitLabel, toggleItem } from 'Lib/wardrobe/manualTrip'
import { Chip, INPUT_STYLE, Sheet } from './TripBits'
import { BTN_PRIMARY, BTN_SECONDARY, BTN_GHOST, CATEGORY_LABEL, INPUT, LABEL, Notice, Spinner, ErrorBanner } from './ui'

const GROUPS = [
  ['top', 'Tops'],
  ['bottom', 'Bottoms'],
  ['outerwear', 'Jackets'],
  ['shoes', 'Shoes'],
  ['accessory', 'Extras'],
]
const lc = (id) => String(id || '').toLowerCase()
export const itemName = (it) => (it && (it.subcategory || CATEGORY_LABEL[it.category])) || 'Item'

/** Small square photo of a closet item. */
export function Thumb({ item, urls, className = 'tw-h-12 tw-w-12' }) {
  return (
    <span className={`tw-relative tw-block tw-shrink-0 tw-overflow-hidden tw-rounded-lg tw-bg-stone-100 ${className}`}>
      {item && urls && urls[item.image_path] && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={urls[item.image_path]} alt="" loading="lazy" className="tw-absolute tw-inset-0 tw-w-full tw-h-full tw-object-cover" />
      )}
    </span>
  )
}

/**
 * day: the trip day ({ index, outfits }); outfit: the outfit to edit, or null for a new one.
 * packIds: what I'm packing. onSave({ id?, label, itemIds }) may return a promise (errors are shown).
 */
export default function ManualOutfitEditor({ day, outfit, packIds, items, urls, onClose, onSave }) {
  const [label, setLabel] = useState(outfit ? outfit.label : defaultOutfitLabel(day))
  const [itemIds, setItemIds] = useState(outfit ? outfit.itemIds.slice() : [])
  const [showAll, setShowAll] = useState(false)
  const [full, setFull] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  const packSet = useMemo(() => new Set((packIds || []).map(lc)), [packIds])
  const chosen = useMemo(() => new Set(itemIds.map(lc)), [itemIds])
  const byId = useMemo(() => {
    const m = {}
    ;(items || []).forEach((it) => {
      m[lc(it.id)] = it
    })
    return m
  }, [items])
  const isPacked = (it) => packSet.has(lc(it.id))
  const tagged = (items || []).filter((it) => GROUPS.some(([c]) => c === it.category))
  const packedOpts = tagged.filter((it) => isPacked(it) || chosen.has(lc(it.id)))
  const otherOpts = tagged.filter((it) => !packedOpts.includes(it))
  const options = showAll ? packedOpts.concat(otherOpts) : packedOpts
  const groups = GROUPS.map(([cat, name]) => ({ cat, name, list: options.filter((it) => it.category === cat) })).filter((g) => g.list.length)
  const selectedItems = itemIds.map((id) => byId[lc(id)]).filter(Boolean)

  const tap = (id) => {
    const r = toggleItem(itemIds, id)
    setItemIds(r.itemIds)
    setFull(r.full)
  }

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await onSave({ ...(outfit ? { id: outfit.id } : {}), label: label.trim() || defaultOutfitLabel(day), itemIds })
    } catch (e) {
      setError(e.message)
      setSaving(false)
    }
  }

  return (
    <Sheet label={outfit ? 'Edit outfit' : 'Add outfit'} onClose={onClose} locked={saving}>
      <div className="tw-space-y-5">
        <div>
          <p className="tw-m-0 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-400">Day {day.index}</p>
          <h3 className="tw-m-0 tw-mt-1 tw-font-serif tw-text-xl tw-font-normal">{outfit ? 'Edit outfit' : 'Add an outfit'}</h3>
        </div>

        <div>
          <label htmlFor="wd-outfit-label" className={LABEL}>
            Name
          </label>
          <input
            id="wd-outfit-label"
            type="text"
            value={label}
            maxLength={MAX_LABEL}
            onChange={(e) => setLabel(e.target.value)}
            className={INPUT}
            style={INPUT_STYLE}
          />
          <div className="tw-mt-2 tw-flex tw-flex-wrap tw-gap-2">
            {LABEL_CHIPS.map((c) => (
              <Chip key={c} on={label === c} onClick={() => setLabel(c)}>
                {c}
              </Chip>
            ))}
          </div>
        </div>

        <div>
          <p className={LABEL}>
            Pieces · {itemIds.length} of {MAX_OUTFIT_ITEMS}
          </p>
          {selectedItems.length ? (
            <div className="tw-flex tw-gap-1.5 tw-overflow-x-auto tw-pb-1">
              {selectedItems.map((it) => (
                <button
                  key={it.id}
                  type="button"
                  onClick={() => tap(it.id)}
                  aria-label={`Remove ${itemName(it)}`}
                  className="tw-relative tw-m-0 tw-p-0 tw-border-0 tw-bg-transparent active:tw-bg-transparent focus:tw-border-0 tw-cursor-pointer"
                >
                  <Thumb item={it} urls={urls} className="tw-h-14 tw-w-14" />
                  <span aria-hidden className="tw-absolute tw-right-0.5 tw-top-0.5 tw-flex tw-h-5 tw-w-5 tw-items-center tw-justify-center tw-rounded-full tw-bg-black/60 tw-text-xs tw-text-white">
                    ×
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <p className="tw-m-0 tw-text-sm tw-text-stone-500">Tap clothes below to add them. Anything can repeat across days.</p>
          )}
          {full && <p className="tw-m-0 tw-mt-1 tw-text-sm tw-text-amber-700">An outfit can have at most {MAX_OUTFIT_ITEMS} pieces.</p>}
        </div>

        {groups.length === 0 ? (
          <Notice>
            {tagged.length ? "You haven't picked any clothes for this trip yet — tap “Show whole closet”." : 'Your closet is empty — add and tag some clothes first.'}
          </Notice>
        ) : (
          groups.map(({ cat, name, list }) => (
            <section key={cat} aria-label={name}>
              <p className="tw-m-0 tw-mb-2 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-500">{name}</p>
              <div className="tw-grid tw-grid-cols-3 tw-gap-2">
                {list.map((it) => {
                  const on = chosen.has(lc(it.id))
                  return (
                    <button
                      key={it.id}
                      type="button"
                      role="checkbox"
                      aria-checked={on}
                      aria-label={itemName(it)}
                      onClick={() => tap(it.id)}
                      className="tw-block tw-w-full tw-min-w-0 tw-m-0 tw-p-0 tw-text-left tw-border-0 tw-bg-transparent active:tw-bg-transparent focus:tw-border-0 tw-cursor-pointer"
                    >
                      <div className={`tw-relative tw-aspect-square tw-w-full tw-overflow-hidden tw-rounded-xl tw-bg-stone-100 ${on ? 'tw-ring-2 tw-ring-stone-900 tw-ring-offset-2' : ''}`}>
                        {urls[it.image_path] && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={urls[it.image_path]} alt="" loading="lazy" className="tw-absolute tw-inset-0 tw-w-full tw-h-full tw-object-cover" />
                        )}
                        {on && (
                          <span aria-hidden className="tw-absolute tw-right-1.5 tw-top-1.5 tw-flex tw-h-6 tw-w-6 tw-items-center tw-justify-center tw-rounded-full tw-bg-stone-900 tw-text-xs tw-text-white">
                            ✓
                          </span>
                        )}
                        {!isPacked(it) && (
                          <span className="tw-absolute tw-left-1.5 tw-top-1.5 tw-rounded-full tw-bg-white/90 tw-px-2 tw-py-0.5 tw-text-[10px] tw-font-semibold tw-text-stone-700">Not packed</span>
                        )}
                      </div>
                      <p className="tw-m-0 tw-mt-1 tw-truncate tw-text-xs tw-capitalize tw-text-stone-600">{itemName(it)}</p>
                    </button>
                  )
                })}
              </div>
            </section>
          ))
        )}

        {(otherOpts.length > 0 || showAll) && (
          <div>
            <button type="button" onClick={() => setShowAll((v) => !v)} className={`${BTN_GHOST} tw-w-full tw-text-sm`}>
              {showAll ? "Only what I'm packing" : `Show whole closet (${otherOpts.length} more)`}
            </button>
            {showAll && <p className="tw-m-0 tw-text-center tw-text-xs tw-text-stone-500">Choosing a piece you didn&apos;t pick adds it to what you&apos;re packing.</p>}
          </div>
        )}

        <ErrorBanner message={error} onDismiss={() => setError(null)} />
        <div className="tw-sticky tw-bottom-0 tw-flex tw-gap-3 tw-bg-stone-50 tw-py-3">
          <button type="button" onClick={onClose} disabled={saving} className={BTN_SECONDARY}>
            Cancel
          </button>
          <button type="button" onClick={save} disabled={saving} className={`${BTN_PRIMARY} tw-flex-1`}>
            {saving ? <Spinner light className="tw-w-4 tw-h-4" /> : null}
            {outfit ? 'Save outfit' : itemIds.length ? 'Add outfit' : 'Add empty outfit'}
          </button>
        </div>
      </div>
    </Sheet>
  )
}
