import { db, type GeoCacheRow } from './db'

export interface GeoPoint {
  lat: number
  lng: number
  bbox?: GeoCacheRow['bbox']
}

interface Hit {
  lat: string
  lon: string
  boundingbox?: string[]
}

// OpenStreetMap's free search service allows at most one request per second.
const MIN_GAP_MS = 1100
let queue: Promise<unknown> = Promise.resolve()
let lastRequest = 0

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

const toPoint = (h: Hit): GeoPoint => {
  const bbox = h.boundingbox?.map(Number)
  return { lat: Number(h.lat), lng: Number(h.lon), bbox: bbox?.length === 4 ? (bbox as GeoCacheRow['bbox']) : undefined }
}

async function search(q: string, extra: Record<string, string> = {}): Promise<GeoPoint[]> {
  await wait(Math.max(0, lastRequest + MIN_GAP_MS - Date.now()))
  lastRequest = Date.now()
  const params = new URLSearchParams({ format: 'jsonv2', q, limit: '1', ...extra })
  const res = await fetch(`https://nominatim.openstreetmap.org/search?${params}`)
  if (!res.ok) throw new Error(`Map search failed (${res.status})`)
  return ((await res.json()) as Hit[]).map(toPoint)
}

/**
 * Run a lookup through the one-request-per-second queue, remembering the result (including "not found")
 * under `key`. Network failures are not remembered.
 */
async function cached(key: string, run: () => Promise<GeoPoint | null>): Promise<GeoPoint | null> {
  const k = key.trim().toLowerCase()
  const read = async () => {
    const row = await db.geocache.get(k)
    return row && { point: row.found ? { lat: row.lat!, lng: row.lng!, bbox: row.bbox } : null }
  }
  const hit = await read()
  if (hit) return hit.point

  const job = queue.then(async () => {
    const again = await read() // another caller may have fetched it while we queued
    if (again) return again.point
    const point = await run()
    await db.geocache.put({ q: k, found: !!point, ...point, at: Date.now() })
    return point
  })
  queue = job.catch(() => undefined)
  return job
}

/** Look up a place name or address: the search service's single best match. */
export function geocode(query: string): Promise<GeoPoint | null> {
  if (!query.trim()) return Promise.resolve(null)
  return cached(query, async () => (await search(query))[0] ?? null)
}

const KM_PER_DEG = 111

export function distanceKm(a: GeoPoint, b: GeoPoint) {
  const dLat = (a.lat - b.lat) * KM_PER_DEG
  const dLng = (a.lng - b.lng) * KM_PER_DEG * Math.cos((b.lat * Math.PI) / 180)
  return Math.hypot(dLat, dLng)
}

const nearest = (hits: GeoPoint[], anchor: GeoPoint) =>
  hits.reduce<GeoPoint | null>((best, h) => (!best || distanceKm(h, anchor) < distanceKm(best, anchor) ? h : best), null)

const norm = (t: string) =>
  t
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // é → e
    .replace(/['’`]/g, '') // Torchy's → torchys
    .replace(/&/g, ' and ')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

const SKIP = new Set(['the', 'a', 'an', 'of', 'at', 'in', 'on', 'and', 'to'])

/**
 * True when every meaningful word of the place name shows up in the result's name or address,
 * allowing abbreviations ("St" for "Street"). Rejects fuzzy look-alikes such as
 * "Casa Boutique Hotel" for "Kompose Boutique Hotel".
 */
function namesMatch(place: string, resultText: string) {
  const want = norm(place).filter((w) => !SKIP.has(w))
  const have = norm(resultText)
  return want.length > 0 && want.every((w) => have.some((h) => h === w || (w.length >= 2 && h.startsWith(w))))
}

interface PhotonFeature {
  geometry: { coordinates: [number, number] }
  properties: { name?: string; street?: string; housenumber?: string; district?: string; city?: string; extent?: [number, number, number, number] }
}

/** Photon: a second free OpenStreetMap search that tolerates spelling differences and ranks by distance from a point. */
async function photon(q: string, near: GeoPoint): Promise<{ point: GeoPoint; text: string }[]> {
  await wait(Math.max(0, lastRequest + MIN_GAP_MS - Date.now()))
  lastRequest = Date.now()
  const params = new URLSearchParams({ q, lat: near.lat.toFixed(5), lon: near.lng.toFixed(5), limit: '10', lang: 'en' })
  const res = await fetch(`https://photon.komoot.io/api/?${params}`)
  if (!res.ok) throw new Error(`Map search failed (${res.status})`)
  const { features } = (await res.json()) as { features: PhotonFeature[] }
  return features.map((f) => {
    const p = f.properties
    return {
      point: { lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] },
      text: [p.name, p.housenumber, p.street, p.district, p.city].filter(Boolean).join(' '),
    }
  })
}

/**
 * Find the match for `place` closest to `anchor` (usually where the traveler stayed), no further than `maxKm`.
 *  1. Search a tight box of about 4 km around the anchor, then a wider one of about `boxKm`, taking the nearest
 *     of up to 10 matches. This finds "Whole Foods" as the branch down the street rather than the first one in
 *     the index (the search ranks by importance, not distance, so the tight box matters for chains).
 *  2. Ask Photon, which forgives spelling differences ("Torchys", "Mozarts Coffee"). Its results are fuzzy, so only
 *     ones whose name really matches count. A close match within `maxKm` wins; an exact-name match may be up to
 *     150 km away, which covers day trips out of town.
 *  3. Search "place, area" without a box and take the nearest match within `maxKm`.
 */
export function geocodeNear(place: string, area: string, anchor: GeoPoint, boxKm = 30, maxKm = 80): Promise<GeoPoint | null> {
  const key = `near3 ${anchor.lat.toFixed(3)},${anchor.lng.toFixed(3)} ${boxKm}/${maxKm} | ${place} | ${area}`
  return cached(key, async () => {
    for (const km of [4, boxKm]) {
      const dLat = km / KM_PER_DEG
      const dLng = km / (KM_PER_DEG * Math.cos((anchor.lat * Math.PI) / 180))
      const viewbox = [anchor.lng - dLng, anchor.lat + dLat, anchor.lng + dLng, anchor.lat - dLat].map((n) => n.toFixed(5)).join(',')
      const inBox = await search(place, { viewbox, bounded: '1', limit: '10' })
      if (inBox.length) return nearest(inBox, anchor)
    }

    try {
      const matches = (await photon(place, anchor)).filter((h) => namesMatch(place, h.text))
      const exact = (h: { text: string }) => norm(place).join(' ') === norm(h.text).slice(0, norm(place).length).join(' ')
      const ok = matches.filter((h) => distanceKm(h.point, anchor) <= (exact(h) ? Math.max(maxKm, 150) : maxKm))
      const best = nearest(ok.map((h) => h.point), anchor)
      if (best) return best
    } catch {
      // Photon is a bonus; carry on with the regular search if it is down
    }

    const wide = (await search(`${place}, ${area}`, { limit: '10' })).filter((h) => distanceKm(h, anchor) <= maxKm)
    return nearest(wide, anchor)
  })
}

/** How far from the anchor to accept a pin: the destination's own size, at least `min` km and at most 300 km. */
export function reachKm(dest: GeoPoint | null | undefined, min = 40) {
  if (!dest?.bbox) return min
  const [s, n, w, e] = dest.bbox
  const half = Math.max(distanceKm({ lat: s, lng: w }, { lat: n, lng: w }), distanceKm({ lat: s, lng: w }, { lat: s, lng: e })) / 2
  return Math.min(300, Math.max(min, half * 1.5))
}
