// "What I'm packing": closet grid grouped by category, tap to pick / unpick. Used by the trip wizard (its own step)
// and by TripView (sheet to change the picks). Controlled: `selected` (item ids) + onChange(nextIds).
import { useMemo } from 'react'
import { packSummary } from 'Lib/wardrobe/tripPlan'
import { CATEGORY_LABEL, Notice } from './ui'

const GROUPS = [
  ['top', 'Tops'],
  ['bottom', 'Bottoms'],
  ['outerwear', 'Jackets'],
  ['shoes', 'Shoes'],
  ['accessory', 'Extras'],
]

const COUNT_WORDS = [
  ['top', 'top', 'tops'],
  ['bottom', 'bottom', 'bottoms'],
  ['outerwear', 'jacket', 'jackets'],
  ['shoes', 'shoes', 'shoes'],
  ['accessory', 'extra', 'extras'],
]
const countsText = (counts) =>
  COUNT_WORDS.filter(([c]) => counts[c] > 0)
    .map(([c, one, many]) => `${counts[c]} ${counts[c] === 1 ? one : many}`)
    .join(' · ')

const itemName = (it) => it.subcategory || CATEGORY_LABEL[it.category] || 'Item'

/**
 * items: closet rows; urls: signed photo urls by image_path; days: trip length (for the tops hint);
 * noJacket: hides the Jackets group (and doesn't count picked jackets).
 * countsOnly: just "N pieces picked · 3 tops · 2 bottoms" — no tops-vs-days hint and no "needs a top" problem
 * (used by "My own plan" trips, where the owner builds every outfit).
 */
export default function PackPicker({ items, urls, selected, onChange, days, noJacket, countsOnly }) {
  const picked = useMemo(() => new Set(selected || []), [selected])
  const summary = packSummary(selected, items, { days, noJacket })
  const groups = GROUPS.filter(([cat]) => !(noJacket && cat === 'outerwear'))
    .map(([cat, label]) => ({ cat, label, list: (items || []).filter((it) => it.category === cat) }))
    .filter((g) => g.list.length > 0)

  const toggle = (id) => onChange(picked.has(id) ? selected.filter((x) => x !== id) : [...(selected || []), id])
  const setGroup = (list, on) => {
    const ids = list.map((it) => it.id)
    const rest = (selected || []).filter((x) => !ids.includes(x))
    onChange(on ? rest.concat(ids) : rest)
  }

  if (!groups.length) return <Notice>Your closet is empty — add and tag some clothes first.</Notice>

  return (
    <div className="tw-space-y-5">
      <div className="tw-rounded-xl tw-border tw-border-solid tw-border-stone-200 tw-bg-white tw-px-4 tw-py-3" aria-live="polite">
        <p className="tw-m-0 tw-text-sm tw-font-medium tw-text-stone-900">
          {summary.total} piece{summary.total === 1 ? '' : 's'} picked
          {countsOnly ? (countsText(summary.counts) ? ` · ${countsText(summary.counts)}` : '') : summary.hint ? ` · ${summary.hint}` : ''}
        </p>
        {!countsOnly && summary.repeatHint && <p className="tw-m-0 tw-mt-0.5 tw-text-sm tw-text-amber-700">{summary.repeatHint}</p>}
        {!countsOnly && summary.problem && <p className="tw-m-0 tw-mt-0.5 tw-text-sm tw-text-rose-700">{summary.problem}</p>}
      </div>

      {groups.map(({ cat, label, list }) => {
        const n = list.filter((it) => picked.has(it.id)).length
        const all = n === list.length
        return (
          <section key={cat} aria-label={label}>
            <div className="tw-mb-2 tw-flex tw-items-center tw-justify-between tw-gap-3">
              <p className="tw-m-0 tw-text-xs tw-font-semibold tw-uppercase tw-tracking-wider tw-text-stone-500">
                {label} <span className="tw-font-normal tw-normal-case tw-tracking-normal tw-text-stone-400">· {n} of {list.length}</span>
              </p>
              <button
                type="button"
                onClick={() => setGroup(list, !all)}
                className="tw-m-0 tw-min-h-[36px] tw-px-2 tw-border-0 tw-bg-transparent active:tw-bg-stone-100 focus:tw-border-0 tw-rounded-lg tw-text-sm tw-font-medium tw-text-stone-700 tw-underline tw-cursor-pointer"
              >
                {all ? 'Select none' : 'Select all'}
              </button>
            </div>
            <div className="tw-grid tw-grid-cols-3 tw-gap-2">
              {list.map((it) => {
                const on = picked.has(it.id)
                return (
                  <button
                    key={it.id}
                    type="button"
                    role="checkbox"
                    aria-checked={on}
                    aria-label={itemName(it)}
                    onClick={() => toggle(it.id)}
                    className="tw-block tw-w-full tw-min-w-0 tw-m-0 tw-p-0 tw-text-left tw-border-0 tw-bg-transparent active:tw-bg-transparent focus:tw-border-0 tw-cursor-pointer"
                  >
                    <div
                      className={`tw-relative tw-aspect-square tw-w-full tw-overflow-hidden tw-rounded-xl tw-bg-stone-100 tw-transition-opacity ${
                        on ? 'tw-ring-2 tw-ring-stone-900 tw-ring-offset-2' : 'tw-opacity-60'
                      }`}
                    >
                      {urls && urls[it.image_path] && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={urls[it.image_path]} alt="" loading="lazy" className="tw-absolute tw-inset-0 tw-w-full tw-h-full tw-object-cover" />
                      )}
                      <span
                        aria-hidden
                        className={`tw-absolute tw-right-1.5 tw-top-1.5 tw-flex tw-h-7 tw-w-7 tw-items-center tw-justify-center tw-rounded-full tw-border-2 tw-border-solid tw-text-sm tw-font-semibold ${
                          on ? 'tw-border-stone-900 tw-bg-stone-900 tw-text-white' : 'tw-border-white tw-bg-white/70 tw-text-transparent'
                        }`}
                      >
                        ✓
                      </span>
                    </div>
                    <p className={`tw-m-0 tw-mt-1 tw-truncate tw-text-xs tw-capitalize ${on ? 'tw-font-medium tw-text-stone-900' : 'tw-text-stone-500'}`}>{itemName(it)}</p>
                  </button>
                )
              })}
            </div>
          </section>
        )
      })}
    </div>
  )
}
