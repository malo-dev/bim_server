import axios from 'axios';
import { roadRoute } from '../services/roadRoute.service.js';

// Position de l'utilisateur (lat/lng en query) : sert à chercher les adresses
// AUTOUR DE LUI. Avant, tout était forcé sur Kinshasa — un passager à Bunia
// obtenait des coordonnées (donc une distance et un prix) à 1 500 km de là.
const KINSHASA = { lat: -4.4419, lng: 15.2663 };
function nearOf(query) {
  const lat = parseFloat(query.lat);
  const lng = parseFloat(query.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng };
  return null;
}

// GET /transport/geocode?address=...&lat=..&lng=.. — convertit une adresse tapée
// par l'utilisateur en coordonnées GPS (Google Geocoding API), pour afficher un
// pin destination sur la carte et calculer une vraie distance (Haversine)
// au lieu du fallback déterministe basé sur le texte de l'adresse.
export const geocodeAddress = async (req, res) => {
  try {
    const { address } = req.query;
    if (!address || !address.trim()) {
      return res.status(400).json({ message: 'address est obligatoire' });
    }

    const apiKey = process.env.GOOGLE_MAPS_JS_API_KEY;
    if (!apiKey) return res.status(503).json({ message: 'Geocoding indisponible (clé API manquante)' });

    const near = nearOf(req.query);
    const params = near
      ? {
          address: address.trim(),
          components: 'country:CD',
          // Zone d'environ 45 km autour de l'utilisateur, privilégiée par Google.
          bounds: `${near.lat - 0.4},${near.lng - 0.4}|${near.lat + 0.4},${near.lng + 0.4}`,
          key: apiKey,
        }
      : { address: `${address}, Kinshasa, République Démocratique du Congo`, key: apiKey };

    const resp = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', { params });

    const result = resp.data?.results?.[0];
    if (!result) return res.status(404).json({ message: 'Adresse introuvable' });

    const { lat, lng } = result.geometry.location;
    return res.status(200).json({
      data: { lat, lng, formattedAddress: result.formatted_address },
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// GET /transport/autocomplete?input=...&lat=..&lng=.. — suggestions d'adresses
// pendant la saisie du champ "Où allez-vous" (Google Places Autocomplete),
// limitées à la RDC et centrées sur la position de l'utilisateur.
export const autocompleteAddress = async (req, res) => {
  try {
    const { input } = req.query;
    if (!input || !input.trim()) {
      return res.status(200).json({ data: [] });
    }

    const apiKey = process.env.GOOGLE_MAPS_JS_API_KEY;
    if (!apiKey) return res.status(503).json({ message: 'Autocomplete indisponible (clé API manquante)' });

    const near = nearOf(req.query) || KINSHASA;
    const resp = await axios.get('https://maps.googleapis.com/maps/api/place/autocomplete/json', {
      params: {
        input: input.trim(),
        key: apiKey,
        components: 'country:cd',
        location: `${near.lat},${near.lng}`,
        radius: 50000,
      },
    });

    const predictions = resp.data?.predictions || [];
    return res.status(200).json({
      data: predictions.map((p) => ({ placeId: p.place_id, description: p.description })),
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// GET /transport/place-details?placeId=... — résout une suggestion choisie
// dans la liste d'autocomplete en coordonnées GPS exactes.
export const placeDetails = async (req, res) => {
  try {
    const { placeId } = req.query;
    if (!placeId) return res.status(400).json({ message: 'placeId est obligatoire' });

    const apiKey = process.env.GOOGLE_MAPS_JS_API_KEY;
    if (!apiKey) return res.status(503).json({ message: 'Geocoding indisponible (clé API manquante)' });

    const resp = await axios.get('https://maps.googleapis.com/maps/api/place/details/json', {
      params: { place_id: placeId, key: apiKey, fields: 'geometry,formatted_address' },
    });

    const result = resp.data?.result;
    if (!result) return res.status(404).json({ message: 'Adresse introuvable' });

    const { lat, lng } = result.geometry.location;
    return res.status(200).json({
      data: { lat, lng, formattedAddress: result.formatted_address },
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/* Page carte BIM Transport — servie par le backend et chargée dans une WebView
 * côté app mobile (pas de dépendance native react-native-maps, compatible Expo Go).
 *
 * L'app pousse l'état de la course avec window.setRideState({ pickup, dest, car,
 * status, padTop, padBottom }) (voir components/transport/LiveMap.tsx). La page :
 *   - place départ, arrivée et véhicule (flèche orientée dans le sens de la marche) ;
 *   - trace l'itinéraire utile selon le statut, comme Uber / Bolt :
 *       accepted / arriving → véhicule → point de prise en charge
 *       in_progress         → véhicule → destination
 *       sinon               → départ → destination (aperçu du trajet)
 *   - renvoie distance et durée restantes à l'app ({ type: 'route', ... }) ;
 *   - suit le véhicule tant que l'utilisateur n'a pas déplacé la carte (bouton
 *     « recentrer » sinon).
 * Si l'API Directions n'est pas activée sur la clé, l'itinéraire retombe sur une
 * ligne droite avec une estimation — la carte reste utilisable.
 * window.updateChauffeurPosition(lat, lng) est conservé pour les anciennes
 * versions de l'app et le suivi des livraisons. */
// ── Itinéraire par la route (tracé bleu de la carte) ───────────────────────
// Appelé par la page de carte quand le service d'itinéraire de Google n'est
// pas disponible dans le navigateur.
export const getRoute = async (req, res) => {
  try {
    const q = req.query;
    const route = await roadRoute({ lat: q.fromLat, lng: q.fromLng }, { lat: q.toLat, lng: q.toLng });
    if (!route) return res.status(200).json({ data: null });
    // Tracé allégé : inutile d'envoyer des milliers de points à un téléphone.
    const step = Math.max(1, Math.ceil(route.points.length / 400));
    const points = route.points.filter((_, i) => i % step === 0 || i === route.points.length - 1);
    res.setHeader('Cache-Control', 'public, max-age=120');
    return res.status(200).json({
      data: { distanceKm: Math.round(route.km * 10) / 10, durationMin: route.min, points },
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

export const renderTransportMap = (req, res) => {
  const apiKey = process.env.GOOGLE_MAPS_JS_API_KEY || '';

  if (!apiKey) {
    return res.status(200).send(`<!DOCTYPE html><html><body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:#64748b">
      Carte indisponible (clé API manquante)
    </body></html>`);
  }

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <style>
    html,body,#map{height:100%;margin:0;padding:0;background:#EEF2F8}
    body.dark,body.dark #map{background:#0F1A2E}
    #recenter{position:absolute;right:12px;bottom:62px;width:44px;height:44px;border-radius:22px;border:0;
      background:#fff;box-shadow:0 2px 10px rgba(15,23,42,.28);display:none;align-items:center;justify-content:center;padding:0}
    body.dark #recenter{background:#1A2540}
    #recenter svg{width:22px;height:22px;fill:none;stroke:#0062FF;stroke-width:2.2;stroke-linecap:round}
    #tools{position:absolute;left:12px;bottom:62px;display:flex;flex-direction:column;gap:8px;z-index:5}
    #tools button{height:40px;padding:0 14px;border-radius:20px;border:0;background:#fff;color:#0F172A;
      font:600 13px/1 -apple-system,Roboto,'Segoe UI',sans-serif;box-shadow:0 2px 10px rgba(15,23,42,.28)}
    #tools button.on{background:#0062FF;color:#fff}
    body.dark #tools button{background:#1A2540;color:#EAF0FF}
    body.dark #tools button.on{background:#0062FF;color:#fff}
    #toast{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);background:rgba(15,23,42,.88);color:#fff;
      font:500 13px/1.3 -apple-system,Roboto,'Segoe UI',sans-serif;padding:10px 14px;border-radius:12px;display:none;z-index:6;max-width:76%;text-align:center}
    .tag{position:absolute;transform:translate(-50%,-100%);background:#fff;color:#0F172A;font:600 12px/1 -apple-system,Roboto,'Segoe UI',sans-serif;
      padding:6px 10px;border-radius:999px;box-shadow:0 2px 8px rgba(15,23,42,.3);white-space:nowrap;pointer-events:none;max-width:180px;overflow:hidden;text-overflow:ellipsis}
    body.dark .tag{background:#1A2540;color:#EAF0FF}
    .tag.car{background:#0062FF;color:#fff}
  </style>
</head>
<body>
  <div id="map"></div>
  <div id="tools">
    <button id="sv" aria-label="Vue 360 degrés du lieu">Vue 360°</button>
    <button id="sat" aria-label="Vue satellite">Satellite</button>
  </div>
  <div id="toast"></div>
  <button id="recenter" aria-label="Recentrer la carte">
    <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="1.6" fill="#0062FF"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>
  </button>
  <script>
    var QS = new URLSearchParams(window.location.search);
    var DARK = QS.get('dark') === '1';
    if (DARK) document.body.className = 'dark';
    var DEFAULT_CENTER = { lat: -4.4419, lng: 15.2663 }; // Kinshasa

    var map, pickupMarker, destMarker, carMarker, routeLine, dirService;
    var dirDenied = false, reqSeq = 0;
    var S = { pickup: null, dest: null, car: null, status: '', padTop: 50, padBottom: 50, pickupLabel: '', destLabel: '', carLabel: '' };
    var userMoved = false, heading = 0, carAnim = null;
    var lastRoute = { key: '', at: 0, from: null };
    var lastFit = { key: '', car: null, span: 0 };

    var LIGHT_STYLE = [
      { elementType: 'geometry', stylers: [{ color: '#f5f7fb' }] },
      { elementType: 'labels.text.fill', stylers: [{ color: '#64748b' }] },
      { elementType: 'labels.text.stroke', stylers: [{ color: '#ffffff' }] },
      { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#ffffff' }] },
      { featureType: 'road', elementType: 'geometry.stroke', stylers: [{ color: '#e2e8f0' }] },
      { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#dbeafe' }] },
      { featureType: 'poi', elementType: 'labels.text.fill', stylers: [{ color: '#334155' }] }
    ];
    var DARK_STYLE = [
      { elementType: 'geometry', stylers: [{ color: '#0f1a2e' }] },
      { elementType: 'labels.text.fill', stylers: [{ color: '#a3b4d0' }] },
      { elementType: 'labels.text.stroke', stylers: [{ color: '#0b1220' }] },
      { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#22304f' }] },
      { featureType: 'road', elementType: 'geometry.stroke', stylers: [{ color: '#16213a' }] },
      { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#081023' }] },
      { featureType: 'poi', elementType: 'labels.text.fill', stylers: [{ color: '#d5e0f5' }] }
    ];

    function post(type, payload) {
      var msg = Object.assign({ type: type }, payload || {});
      if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(msg));
      // Intégrée dans admin-bim (iframe) : mêmes messages vers la page parente.
      else if (window.parent && window.parent !== window) window.parent.postMessage(Object.assign({ source: 'bim-map' }, msg), '*');
    }

    function pt(lat, lng) {
      lat = parseFloat(lat); lng = parseFloat(lng);
      if (isNaN(lat) || isNaN(lng) || (lat === 0 && lng === 0)) return null;
      return { lat: lat, lng: lng };
    }
    function clean(p) { return p ? pt(p.lat, p.lng) : null; }

    function distM(a, b) {
      var R = 6371000, toR = Math.PI / 180;
      var dLat = (b.lat - a.lat) * toR, dLng = (b.lng - a.lng) * toR;
      var x = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
      return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
    }
    function bearing(a, b) {
      var toR = Math.PI / 180;
      var y = Math.sin((b.lng - a.lng) * toR) * Math.cos(b.lat * toR);
      var x = Math.cos(a.lat * toR) * Math.sin(b.lat * toR) -
        Math.sin(a.lat * toR) * Math.cos(b.lat * toR) * Math.cos((b.lng - a.lng) * toR);
      return (Math.atan2(y, x) / toR + 360) % 360;
    }

    function dotIcon(color) {
      return { path: google.maps.SymbolPath.CIRCLE, fillColor: color, fillOpacity: 1, strokeColor: '#fff', strokeWeight: 3, scale: 9 };
    }
    function squareIcon(color) {
      return { path: 'M -7,-7 7,-7 7,7 -7,7 Z', fillColor: color, fillOpacity: 1, strokeColor: '#fff', strokeWeight: 3, scale: 1 };
    }
    function carIcon() {
      return { path: 'M 0,-12 L 8,9 L 0,4.5 L -8,9 Z', rotation: heading, fillColor: '#0062FF', fillOpacity: 1,
        strokeColor: '#ffffff', strokeWeight: 2, scale: 1.5, anchor: new google.maps.Point(0, 0) };
    }

    // Tronçon à afficher selon l'état de la course.
    function currentLeg() {
      var st = S.status;
      if (S.car && S.pickup && (st === 'accepted' || st === 'arriving')) return { key: 'to_pickup', from: S.car, to: S.pickup };
      if (S.car && S.dest && st === 'in_progress') return { key: 'to_dest', from: S.car, to: S.dest };
      if (S.pickup && S.dest) return { key: 'trip', from: S.pickup, to: S.dest };
      return null;
    }

    function straight(leg) {
      routeLine.setPath([leg.from, leg.to]);
      var km = distM(leg.from, leg.to) / 1000 * 1.3; // les rues ne sont pas en ligne droite
      post('route', { leg: leg.key, distanceKm: Math.round(km * 10) / 10, durationMin: Math.max(1, Math.round(km * 2.5)), approx: true });
    }

    // Itinéraire calculé par notre serveur (Google ou OpenStreetMap) quand le
    // service d'itinéraire de Google n'est pas disponible dans cette page.
    function serverRoute(leg, seq) {
      if (typeof fetch !== 'function') { straight(leg); return; }
      var url = 'route?fromLat=' + leg.from.lat + '&fromLng=' + leg.from.lng + '&toLat=' + leg.to.lat + '&toLng=' + leg.to.lng;
      fetch(url).then(function (r) { return r.json(); }).then(function (j) {
        if (seq !== reqSeq) return; // réponse d'une demande dépassée
        var d = j && j.data;
        if (!d || !d.points || d.points.length < 2) { straight(leg); return; }
        var path = [leg.from];
        for (var i = 0; i < d.points.length; i++) path.push({ lat: d.points[i][0], lng: d.points[i][1] });
        path.push(leg.to);
        routeLine.setPath(path);
        post('route', { leg: leg.key, distanceKm: d.distanceKm, durationMin: Math.max(1, d.durationMin) });
      }).catch(function () { if (seq === reqSeq) straight(leg); });
    }

    function drawRoute(leg) {
      if (!leg) { routeLine.setPath([]); lastRoute = { key: '', at: 0, from: null }; return; }
      var now = Date.now();
      var same = lastRoute.key === leg.key;
      // Pas un appel Google par position reçue : au plus un toutes les 15 s,
      // et seulement si le véhicule a vraiment avancé.
      if (same && lastRoute.from && (now - lastRoute.at < 15000 || distM(lastRoute.from, leg.from) < 60)) return;
      lastRoute = { key: leg.key, at: now, from: leg.from };
      if (!same) routeLine.setPath([leg.from, leg.to]);
      var seq = ++reqSeq;
      if (dirDenied) { serverRoute(leg, seq); return; }
      dirService.route({ origin: leg.from, destination: leg.to, travelMode: google.maps.TravelMode.DRIVING }, function (result, status) {
        if (seq !== reqSeq) return; // réponse d'une demande dépassée
        if (status === 'OK' && result.routes && result.routes[0]) {
          var r = result.routes[0], l = r.legs[0];
          routeLine.setPath(r.overview_path);
          post('route', { leg: leg.key, distanceKm: Math.round(l.distance.value / 100) / 10, durationMin: Math.max(1, Math.round(l.duration.value / 60)) });
        } else {
          if (status === 'REQUEST_DENIED') dirDenied = true;
          serverRoute(leg, seq);
        }
      });
    }

    // Flotte (admin) : tous les chauffeurs en ligne, en plus de la course suivie.
    var fleet = [], fleetMarkers = {};
    function renderFleet() {
      var seen = {};
      for (var i = 0; i < fleet.length; i++) {
        var f = fleet[i], p = pt(f.lat, f.lng);
        if (!p) continue;
        seen[f.id] = true;
        var m = fleetMarkers[f.id];
        if (!m) m = fleetMarkers[f.id] = new google.maps.Marker({ map: map, zIndex: 50 });
        m.setPosition(p);
        m.setTitle(f.label || '');
        m.setIcon({ path: google.maps.SymbolPath.CIRCLE, scale: 7, fillColor: f.busy ? '#F59E0B' : '#10B981', fillOpacity: 1, strokeColor: '#ffffff', strokeWeight: 2 });
      }
      for (var id in fleetMarkers) if (!seen[id]) { fleetMarkers[id].setMap(null); delete fleetMarkers[id]; }
    }
    window.setFleet = function (list) {
      var had = fleet.length;
      fleet = Array.isArray(list) ? list : [];
      if (!map) return;
      renderFleet();
      // Première apparition de la flotte sans course suivie : on cadre dessus.
      if (!had && fleet.length && !currentLeg() && !userMoved) fit(null);
    };
    window.addEventListener('message', function (e) {
      var d = e.data;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'rideState') window.setRideState(d.state);
      else if (d.type === 'fleet') window.setFleet(d.fleet);
    });

    function fit(leg) {
      var pts = [];
      if (leg) { pts.push(leg.from); pts.push(leg.to); }
      else {
        if (S.car) pts.push(S.car); if (S.pickup) pts.push(S.pickup); if (S.dest) pts.push(S.dest);
        for (var k = 0; k < fleet.length; k++) { var fp = pt(fleet[k].lat, fleet[k].lng); if (fp) pts.push(fp); }
      }
      if (!pts.length) return;
      var spread = 0;
      for (var j = 1; j < pts.length; j++) spread = Math.max(spread, distM(pts[0], pts[j]));
      if (pts.length === 1 || spread < 25) {
        map.setCenter(pts[0]);
        if (map.getZoom() < 15) map.setZoom(16);
      } else {
        var b = new google.maps.LatLngBounds();
        for (var i = 0; i < pts.length; i++) b.extend(pts[i]);
        map.fitBounds(b, { top: S.padTop + 34, bottom: S.padBottom + 34, left: 44, right: 44 });
      }
      lastFit = { key: leg ? leg.key : 'free', car: S.car, span: spread };
    }

    // Étiquettes (nom du client, du chauffeur…) accrochées aux points de la carte.
    var tags = {};
    function setTag(key, pos, text, dy) {
      var t = tags[key];
      text = text ? String(text).slice(0, 32) : '';
      if (!pos || !text || !google.maps.OverlayView) { if (t && t.getMap()) t.setMap(null); return; }
      if (!t) {
        t = tags[key] = new google.maps.OverlayView();
        t.onAdd = function () {
          var d = document.createElement('div');
          d.className = 'tag' + (key === 'car' ? ' car' : '');
          this.div = d;
          this.getPanes().floatPane.appendChild(d);
        };
        t.draw = function () {
          var pr = this.getProjection();
          if (!this.div || !pr || !this.pos) return;
          var p = pr.fromLatLngToDivPixel(new google.maps.LatLng(this.pos.lat, this.pos.lng));
          if (!p) return;
          this.div.textContent = this.text;
          this.div.style.left = p.x + 'px';
          this.div.style.top = (p.y - this.dy) + 'px';
        };
        t.onRemove = function () { if (this.div && this.div.parentNode) this.div.parentNode.removeChild(this.div); this.div = null; };
      }
      t.pos = pos; t.text = text; t.dy = dy;
      if (t.getMap() !== map) t.setMap(map); else t.draw();
    }
    function syncCarTag() {
      if (!carMarker || !S.carLabel) { setTag('car', null); return; }
      var p = carMarker.getPosition();
      setTag('car', { lat: p.lat(), lng: p.lng() }, S.carLabel, 24);
    }

    function moveCar(to) {
      if (!carMarker) {
        carMarker = new google.maps.Marker({ position: to, map: map, icon: carIcon(), zIndex: 999 });
        return;
      }
      var p = carMarker.getPosition();
      var from = { lat: p.lat(), lng: p.lng() };
      var d = distM(from, to);
      if (d < 0.5) return;
      if (d > 3) { heading = bearing(from, to); carMarker.setIcon(carIcon()); }
      if (carAnim) clearInterval(carAnim);
      if (d > 1500) { carMarker.setPosition(to); return; } // saut GPS : pas de glissade à travers la ville
      var i = 0, steps = 30;
      carAnim = setInterval(function () {
        i++;
        carMarker.setPosition({ lat: from.lat + (to.lat - from.lat) * (i / steps), lng: from.lng + (to.lng - from.lng) * (i / steps) });
        syncCarTag();
        if (i >= steps) { clearInterval(carAnim); carAnim = null; }
      }, 33);
    }

    function render() {
      if (!map) return;
      var st = S.status;

      // Le départ n'a plus d'intérêt une fois le passager à bord.
      var showPickup = S.pickup && st !== 'in_progress';
      if (showPickup) {
        if (!pickupMarker) pickupMarker = new google.maps.Marker({ map: map, icon: dotIcon('#0062FF'), zIndex: 10 });
        pickupMarker.setPosition(S.pickup); pickupMarker.setMap(map);
      } else if (pickupMarker) pickupMarker.setMap(null);

      if (S.dest) {
        if (!destMarker) destMarker = new google.maps.Marker({ map: map, icon: squareIcon(DARK ? '#EAF0FF' : '#0F172A'), zIndex: 10 });
        destMarker.setPosition(S.dest); destMarker.setMap(map);
      } else if (destMarker) destMarker.setMap(null);

      if (S.car) moveCar(S.car);
      else if (carMarker) { carMarker.setMap(null); carMarker = null; }

      setTag('pickup', showPickup ? S.pickup : null, S.pickupLabel, 18);
      setTag('dest', S.dest, S.destLabel, 16);
      syncCarTag();

      var leg = currentLeg();
      drawRoute(leg);

      var key = leg ? leg.key : 'free';
      if (key !== lastFit.key) { userMoved = false; fit(leg); }
      else if (!userMoved && S.car && (!lastFit.car || distM(lastFit.car, S.car) > Math.max(40, lastFit.span * 0.12))) fit(leg);

      var btn = document.getElementById('recenter');
      btn.style.bottom = (S.padBottom + 12) + 'px';
      var tools = document.getElementById('tools');
      if (tools && tools.style) tools.style.bottom = (S.padBottom + 12) + 'px';
      btn.style.display = userMoved ? 'flex' : 'none';
    }

    // Appelé depuis React Native (injectJavaScript) à chaque changement d'état.
    window.setRideState = function (next) {
      if (!next) return;
      // Autre course affichée (admin) : on repart de zéro (itinéraire, cadrage, véhicule).
      if (next.reset) {
        lastRoute = { key: '', at: 0, from: null }; lastFit = { key: '', car: null, span: 0 }; userMoved = false; reqSeq++;
        if (carAnim) { clearInterval(carAnim); carAnim = null; }
        if (carMarker) { carMarker.setMap(null); carMarker = null; }
        if (routeLine) routeLine.setPath([]);
      }
      if ('pickup' in next) S.pickup = clean(next.pickup);
      if ('dest' in next) S.dest = clean(next.dest);
      if ('car' in next) S.car = clean(next.car);
      if (typeof next.status === 'string') S.status = next.status;
      if ('pickupLabel' in next) S.pickupLabel = next.pickupLabel || '';
      if ('destLabel' in next) S.destLabel = next.destLabel || '';
      if ('carLabel' in next) S.carLabel = next.carLabel || '';
      if (typeof next.padTop === 'number') S.padTop = next.padTop;
      if (typeof next.padBottom === 'number') S.padBottom = next.padBottom;
      render();
    };
    // Compatibilité (anciennes versions de l'app, suivi des livraisons).
    window.updateChauffeurPosition = function (lat, lng) { window.setRideState({ car: { lat: lat, lng: lng } }); };

    // Vue 360° (Street View) du lieu et vue satellite : pour reconnaître l'endroit.
    var toastTimer = null;
    function toast(text) {
      var el = document.getElementById('toast');
      if (!el || !el.style) return;
      el.textContent = text; el.style.display = 'block';
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { el.style.display = 'none'; }, 2600);
    }
    function setupTools() {
      var sv = document.getElementById('sv'), sat = document.getElementById('sat');
      if (!sv || !sat || !sv.addEventListener) return;
      var satOn = false;
      sat.addEventListener('click', function () {
        satOn = !satOn;
        map.setMapTypeId(satOn ? 'hybrid' : 'roadmap');
        sat.className = satOn ? 'on' : '';
      });
      if (!google.maps.StreetViewService || !map.getStreetView) { sv.style.display = 'none'; return; }
      var service = new google.maps.StreetViewService();
      var pano = map.getStreetView();
      pano.setOptions({ addressControl: true, enableCloseButton: false, fullscreenControl: false, motionTracking: false, zoomControl: false });
      pano.addListener('visible_changed', function () {
        var on = pano.getVisible();
        sv.className = on ? 'on' : '';
        sv.textContent = on ? 'Fermer 360°' : 'Vue 360°';
        sat.style.display = on ? 'none' : '';
      });
      sv.addEventListener('click', function () {
        if (pano.getVisible()) { pano.setVisible(false); return; }
        // Carte déplacée à la main : on regarde là où elle est centrée ; sinon la
        // destination (ou, à défaut, le point de prise en charge).
        var c = map.getCenter();
        var target = userMoved && c ? { lat: c.lat(), lng: c.lng() } : (S.dest || S.pickup || (c ? { lat: c.lat(), lng: c.lng() } : null));
        if (!target) return;
        service.getPanorama({ location: target, radius: 200 }, function (data, status) {
          if (status === 'OK' && data && data.location) {
            pano.setPano(data.location.pano);
            pano.setPov({ heading: 0, pitch: 0 });
            pano.setVisible(true);
          } else toast('Vue 360° non disponible à cet endroit. Essaie la vue Satellite.');
        });
      });
    }

    function initMap() {
      if (!S.pickup) S.pickup = pt(QS.get('pickupLat'), QS.get('pickupLng'));
      if (!S.dest) S.dest = pt(QS.get('destLat'), QS.get('destLng'));

      map = new google.maps.Map(document.getElementById('map'), {
        center: S.pickup || S.car || S.dest || DEFAULT_CENTER, zoom: 14, maxZoom: 18,
        disableDefaultUI: true, gestureHandling: 'greedy', clickableIcons: false,
        backgroundColor: DARK ? '#0F1A2E' : '#EEF2F8',
        styles: DARK ? DARK_STYLE : LIGHT_STYLE
      });
      routeLine = new google.maps.Polyline({ map: map, strokeColor: DARK ? '#5B9BFF' : '#1A73E8', strokeOpacity: 1, strokeWeight: 6, zIndex: 5 });
      dirService = new google.maps.DirectionsService();

      map.addListener('dragstart', function () { userMoved = true; document.getElementById('recenter').style.display = 'flex'; });
      document.getElementById('recenter').addEventListener('click', function () {
        userMoved = false; this.style.display = 'none'; fit(currentLeg());
      });

      setupTools();
      render();
      renderFleet();
      post('ready', {});
    }

    window.gm_authFailure = function () { post('error', { msg: 'Google Maps : clé refusée' }); };
    window.onerror = function (msg) { post('error', { msg: String(msg) }); };
  </script>
  <script src="https://maps.googleapis.com/maps/api/js?key=${apiKey}&callback=initMap" async defer></script>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Cette page (carte seule, aucune donnée) est aussi affichée dans admin-bim,
  // hébergé sur un autre domaine : on lève l'interdiction d'iframe posée par helmet.
  res.removeHeader('X-Frame-Options');
  return res.status(200).send(html);
};
