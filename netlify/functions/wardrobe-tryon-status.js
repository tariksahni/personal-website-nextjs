/**
 * POST /.netlify/functions/wardrobe-tryon-status   (owner only; Authorization: Bearer <supabase access token>)
 *
 * Request:  { "key": "<try-on key>" }
 * Response: { "status": "pending", "stage", "issues"? }  stage: generating | verifying | regenerating — poll again in ~4s
 *           { "status": "done", "verified"? }           {uid}/tryons/{key}.png is ready (+ {key}.meta.json)
 *           { "status": "error", "error": "<message>" } also saved as {uid}/tryons/{key}.error.json
 *           { "status": "none" }                        nothing running for this key
 *
 * The OpenAI response id is read from {uid}/tryons/{key}.pending.json in the user's storage,
 * never from the client. After the image, a background review (vision model, JSON {pass, issues}) compares it with
 * the owner photo and garment photos; on fail ONE corrected regeneration runs and its result is accepted.
 * Every stored OpenAI response is deleted after use. TRYON_VERIFY=off skips the review (previews, "-pv" keys, never get one).
 */
const { withHandler, parseBody } = require('./_lib/http')
const { requireOwner } = require('./_lib/auth')
const { status } = require('./_lib/tryon')

exports.handler = withHandler(async (event) => {
  const session = await requireOwner(event)
  return status(session, parseBody(event))
})
