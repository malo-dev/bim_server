import axios from 'axios';

/* Itinéraire par la route entre deux points : distance, durée et tracé.
 *
 * Trois sources, essayées dans l'ordre :
 *   1. Google Routes API (nouvelle API),
 *   2. Google Directions API (ancienne API),
 *   3. OSRM (données OpenStreetMap) — sert quand aucune des deux API Google
 *      n'est activée sur la clé du projet.
 * Résultat mis en cache quelques minutes : la carte redemande souvent le même
 * trajet pendant qu'une voiture avance.
 */
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();
// Une API Google refusée (non activée) n'est pas réessayée à chaque demande.
const denied = { routes: 0, directions: 0 };
const DENIED_RETRY_MS = 30 * 60 * 1000;

// eslint-disable-next-line no-undef
const googleKey = () => process.env.GOOGLE_MAPS_SERVER_KEY || process.env.GOOGLE_MAPS_JS_API_KEY || '';
// eslint-disable-next-line no-undef
const osrmBase = () => (process.env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/+$/, '');

/** Décode un tracé encodé (format polyline de Google, aussi utilisé par OSRM). */
export function decodePolyline(encoded) {
  const points = [];
  let index = 0, lat = 0, lng = 0;
  while (index < encoded.length) {
    for (const axis of [0, 1]) {
      let shift = 0, result = 0, byte;
      do {
        byte = encoded.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20 && index < encoded.length);
      const delta = (result & 1) ? ~(result >> 1) : (result >> 1);
      if (axis === 0) lat += delta; else lng += delta;
    }
    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}

async function fromGoogleRoutes(from, to) {
  const key = googleKey();
  if (!key || Date.now() - denied.routes < DENIED_RETRY_MS) return null;
  try {
    const resp = await axios.post('https://routes.googleapis.com/directions/v2:computeRoutes', {
      origin: { location: { latLng: { latitude: from.lat, longitude: from.lng } } },
      destination: { location: { latLng: { latitude: to.lat, longitude: to.lng } } },
      travelMode: 'DRIVE',
    }, {
      headers: {
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline',
      },
      timeout: 4000,
    });
    const r = resp.data?.routes?.[0];
    if (!r?.distanceMeters || !r.polyline?.encodedPolyline) return null;
    return {
      km: r.distanceMeters / 1000,
      min: Math.max(1, Math.round(parseInt(r.duration, 10) / 60) || 1),
      points: decodePolyline(r.polyline.encodedPolyline),
      source: 'google-routes',
    };
  } catch (e) {
    if (e.response?.status === 403 || e.response?.status === 400) denied.routes = Date.now();
    return null;
  }
}

async function fromGoogleDirections(from, to) {
  const key = googleKey();
  if (!key || Date.now() - denied.directions < DENIED_RETRY_MS) return null;
  try {
    const resp = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
      params: { origin: `${from.lat},${from.lng}`, destination: `${to.lat},${to.lng}`, mode: 'driving', key },
      timeout: 4000,
    });
    if (resp.data?.status === 'REQUEST_DENIED') { denied.directions = Date.now(); return null; }
    const route = resp.data?.status === 'OK' ? resp.data.routes?.[0] : null;
    const leg = route?.legs?.[0];
    if (!leg?.distance?.value || !route.overview_polyline?.points) return null;
    return {
      km: leg.distance.value / 1000,
      min: Math.max(1, Math.round((leg.duration?.value || 0) / 60)),
      points: decodePolyline(route.overview_polyline.points),
      source: 'google-directions',
    };
  } catch { return null; }
}

async function fromOsrm(from, to) {
  try {
    const url = `${osrmBase()}/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}`;
    const resp = await axios.get(url, { params: { overview: 'full', geometries: 'polyline' }, timeout: 5000 });
    const r = resp.data?.code === 'Ok' ? resp.data.routes?.[0] : null;
    if (!r?.distance || !r.geometry) return null;
    return {
      km: r.distance / 1000,
      min: Math.max(1, Math.round((r.duration || 0) / 60)),
      points: decodePolyline(r.geometry),
      source: 'osrm',
    };
  } catch { return null; }
}

const valid = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && !(p.lat === 0 && p.lng === 0);

/**
 * @param {{lat:number,lng:number}} from
 * @param {{lat:number,lng:number}} to
 * @returns {Promise<null | {km:number, min:number, points:number[][], source:string}>}
 */
export async function roadRoute(from, to) {
  from = { lat: Number(from?.lat), lng: Number(from?.lng) };
  to = { lat: Number(to?.lat), lng: Number(to?.lng) };
  if (!valid(from) || !valid(to)) return null;

  const ck = [from.lat, from.lng, to.lat, to.lng].map((n) => n.toFixed(4)).join(',');
  const hit = cache.get(ck);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.v;

  const v = (await fromGoogleRoutes(from, to)) || (await fromGoogleDirections(from, to)) || (await fromOsrm(from, to));
  if (v) {
    if (cache.size > 800) cache.clear();
    cache.set(ck, { at: Date.now(), v });
  }
  return v;
}
