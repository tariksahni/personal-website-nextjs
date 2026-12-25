// Static ISO 3166-1 alpha-2 country list for the Trips wizard (no network). Pure module, no imports.

const RAW =
  'AF:Afghanistan|AX:Åland Islands|AL:Albania|DZ:Algeria|AS:American Samoa|AD:Andorra|AO:Angola|AI:Anguilla|' +
  'AQ:Antarctica|AG:Antigua and Barbuda|AR:Argentina|AM:Armenia|AW:Aruba|AU:Australia|AT:Austria|AZ:Azerbaijan|' +
  'BS:Bahamas|BH:Bahrain|BD:Bangladesh|BB:Barbados|BY:Belarus|BE:Belgium|BZ:Belize|BJ:Benin|BM:Bermuda|BT:Bhutan|' +
  'BO:Bolivia|BQ:Caribbean Netherlands|BA:Bosnia and Herzegovina|BW:Botswana|BR:Brazil|IO:British Indian Ocean Territory|' +
  'VG:British Virgin Islands|BN:Brunei|BG:Bulgaria|BF:Burkina Faso|BI:Burundi|CV:Cape Verde|KH:Cambodia|CM:Cameroon|' +
  'CA:Canada|KY:Cayman Islands|CF:Central African Republic|TD:Chad|CL:Chile|CN:China|CX:Christmas Island|' +
  'CC:Cocos (Keeling) Islands|CO:Colombia|KM:Comoros|CG:Congo|CD:DR Congo|CK:Cook Islands|CR:Costa Rica|' +
  "CI:Côte d'Ivoire|HR:Croatia|CU:Cuba|CW:Curaçao|CY:Cyprus|CZ:Czechia|DK:Denmark|DJ:Djibouti|DM:Dominica|" +
  'DO:Dominican Republic|EC:Ecuador|EG:Egypt|SV:El Salvador|GQ:Equatorial Guinea|ER:Eritrea|EE:Estonia|SZ:Eswatini|' +
  'ET:Ethiopia|FK:Falkland Islands|FO:Faroe Islands|FJ:Fiji|FI:Finland|FR:France|GF:French Guiana|PF:French Polynesia|' +
  'GA:Gabon|GM:Gambia|GE:Georgia|DE:Germany|GH:Ghana|GI:Gibraltar|GR:Greece|GL:Greenland|GD:Grenada|GP:Guadeloupe|' +
  'GU:Guam|GT:Guatemala|GG:Guernsey|GN:Guinea|GW:Guinea-Bissau|GY:Guyana|HT:Haiti|VA:Vatican City|HN:Honduras|' +
  'HK:Hong Kong|HU:Hungary|IS:Iceland|IN:India|ID:Indonesia|IR:Iran|IQ:Iraq|IE:Ireland|IM:Isle of Man|IL:Israel|' +
  'IT:Italy|JM:Jamaica|JP:Japan|JE:Jersey|JO:Jordan|KZ:Kazakhstan|KE:Kenya|KI:Kiribati|KP:North Korea|KR:South Korea|' +
  'XK:Kosovo|KW:Kuwait|KG:Kyrgyzstan|LA:Laos|LV:Latvia|LB:Lebanon|LS:Lesotho|LR:Liberia|LY:Libya|LI:Liechtenstein|' +
  'LT:Lithuania|LU:Luxembourg|MO:Macao|MG:Madagascar|MW:Malawi|MY:Malaysia|MV:Maldives|ML:Mali|MT:Malta|' +
  'MH:Marshall Islands|MQ:Martinique|MR:Mauritania|MU:Mauritius|YT:Mayotte|MX:Mexico|FM:Micronesia|MD:Moldova|' +
  'MC:Monaco|MN:Mongolia|ME:Montenegro|MS:Montserrat|MA:Morocco|MZ:Mozambique|MM:Myanmar|NA:Namibia|NR:Nauru|' +
  'NP:Nepal|NL:Netherlands|NC:New Caledonia|NZ:New Zealand|NI:Nicaragua|NE:Niger|NG:Nigeria|NU:Niue|' +
  'NF:Norfolk Island|MK:North Macedonia|MP:Northern Mariana Islands|NO:Norway|OM:Oman|PK:Pakistan|PW:Palau|' +
  'PS:Palestine|PA:Panama|PG:Papua New Guinea|PY:Paraguay|PE:Peru|PH:Philippines|PN:Pitcairn Islands|PL:Poland|' +
  'PT:Portugal|PR:Puerto Rico|QA:Qatar|RE:Réunion|RO:Romania|RU:Russia|RW:Rwanda|BL:Saint Barthélemy|' +
  'SH:Saint Helena|KN:Saint Kitts and Nevis|LC:Saint Lucia|MF:Saint Martin|PM:Saint Pierre and Miquelon|' +
  'VC:Saint Vincent and the Grenadines|WS:Samoa|SM:San Marino|ST:São Tomé and Príncipe|SA:Saudi Arabia|SN:Senegal|' +
  'RS:Serbia|SC:Seychelles|SL:Sierra Leone|SG:Singapore|SX:Sint Maarten|SK:Slovakia|SI:Slovenia|SB:Solomon Islands|' +
  'SO:Somalia|ZA:South Africa|GS:South Georgia|SS:South Sudan|ES:Spain|LK:Sri Lanka|SD:Sudan|SR:Suriname|' +
  'SJ:Svalbard and Jan Mayen|SE:Sweden|CH:Switzerland|SY:Syria|TW:Taiwan|TJ:Tajikistan|TZ:Tanzania|TH:Thailand|' +
  'TL:Timor-Leste|TG:Togo|TK:Tokelau|TO:Tonga|TT:Trinidad and Tobago|TN:Tunisia|TR:Türkiye|TM:Turkmenistan|' +
  'TC:Turks and Caicos Islands|TV:Tuvalu|UG:Uganda|UA:Ukraine|AE:United Arab Emirates|GB:United Kingdom|' +
  'US:United States|UM:U.S. Outlying Islands|VI:U.S. Virgin Islands|UY:Uruguay|UZ:Uzbekistan|VU:Vanuatu|' +
  'VE:Venezuela|VN:Vietnam|WF:Wallis and Futuna|EH:Western Sahara|YE:Yemen|ZM:Zambia|ZW:Zimbabwe'

/** Extra search words per code (common short names / old names). */
const ALIASES = {
  US: ['usa', 'america', 'united states of america'],
  GB: ['uk', 'britain', 'great britain', 'england', 'scotland', 'wales'],
  AE: ['uae', 'dubai', 'emirates'],
  KR: ['korea'],
  CZ: ['czech republic'],
  TR: ['turkey'],
  NL: ['holland'],
  CI: ['ivory coast'],
  CV: ['cabo verde'],
  SZ: ['swaziland'],
  MM: ['burma'],
  MK: ['macedonia'],
  VA: ['holy see'],
  TL: ['east timor'],
  CD: ['democratic republic of the congo'],
}

/** [{ code, name }] sorted by name. */
export const COUNTRIES = RAW.split('|')
  .map((pair) => {
    const i = pair.indexOf(':')
    return { code: pair.slice(0, i), name: pair.slice(i + 1) }
  })
  .sort((a, b) => a.name.localeCompare(b.name))

const BY_CODE = COUNTRIES.reduce((acc, c) => {
  acc[c.code] = c
  return acc
}, {})

/** Lowercase, accents removed ("Côte" → "cote"). */
function fold(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
}

/** { code, name } for an ISO code, or null. */
export function getCountry(code) {
  return BY_CODE[String(code || '').toUpperCase()] || null
}

/** Country name for an ISO code ('' when unknown). */
export function countryName(code) {
  const c = getCountry(code)
  return c ? c.name : ''
}

/** Flag emoji for an ISO alpha-2 code ('' when invalid). */
export function flagEmoji(code) {
  const cc = String(code || '').toUpperCase()
  if (!/^[A-Z]{2}$/.test(cc)) return ''
  return String.fromCodePoint(...[...cc].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65))
}

/**
 * Countries matching a free-text query (accent/case-insensitive), best first:
 * exact code / name / alias, then name prefix, then word prefix, then substring. Max `limit` results.
 * An empty query returns [].
 */
export function searchCountries(query, limit = 8) {
  const q = fold(query)
  if (!q) return []
  const scored = []
  COUNTRIES.forEach((c) => {
    const name = fold(c.name)
    const aliases = (ALIASES[c.code] || []).map(fold)
    let score = 0
    if (q === c.code.toLowerCase() || q === name || aliases.includes(q)) score = 4
    else if (name.startsWith(q) || aliases.some((a) => a.startsWith(q))) score = 3
    else if (name.split(/[\s-]+/).some((w) => w.startsWith(q))) score = 2
    else if (name.includes(q) || aliases.some((a) => a.includes(q))) score = 1
    if (score) scored.push({ c, score })
  })
  return scored
    .sort((a, b) => b.score - a.score || a.c.name.localeCompare(b.c.name))
    .slice(0, limit)
    .map((x) => x.c)
}
