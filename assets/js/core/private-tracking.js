// Envío propio: lógica pura que comparten la tienda y el panel (y los tests).

// Mismo formato que genera la base (private.gen_private_tracking)
const CODE_RE = /^CSE-[2-9A-HJKMNP-Z]{8}$/;

export function normalizeCode(code) {
  return String(code || "").trim().toUpperCase();
}

export function isPrivateCode(code) {
  return CODE_RE.test(normalizeCode(code));
}

// "123" o "CS-123" -> 123; cualquier otra cosa -> null
export function parseOrderNumber(value) {
  const m = String(value || "").trim().match(/^(?:CS-)?(\d{1,9})$/i);
  return m ? Number(m[1]) : null;
}

export function trackingPath(number, code) {
  return `/seguimiento?pedido=${encodeURIComponent(number)}&codigo=${encodeURIComponent(code)}`;
}

export function ageLabel(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  if (s < 60) return `hace ${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `hace ${m} min` : `hace ${Math.floor(m / 60)} h`;
}

// Metros entre dos puntos {lat, lng}
export function distanceMeters(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}
