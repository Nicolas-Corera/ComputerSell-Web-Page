// /seguimiento?pedido=<n>&codigo=<CSE-...>: el envío propio en el mapa. No pide
// sesión: la base responde solo si coinciden número y código.
import { sb, loading } from "../core/supabase.js";
import { normalizeCode, isPrivateCode, parseOrderNumber, trackingPath, ageLabel } from "../core/private-tracking.js";

const POLL = 10000;
const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const number = parseOrderNumber(params.get("pedido"));
const code = normalizeCode(params.get("codigo"));
const fmtDateTime = (d) => new Date(d).toLocaleString("es-AR", { day: "2-digit", month: "long", hour: "2-digit", minute: "2-digit" });

let map = null;
let marker = null;
let frame = 0;
let timer = null;
let asking = false;
let finished = false;

function setState(title, text) {
  $("#trackTitle").textContent = title;
  $("#trackText").textContent = text;
}

// El marcador se desliza hasta la posición nueva en vez de saltar
function glide(to) {
  cancelAnimationFrame(frame);
  const from = marker.getLatLng();
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / 1000);
    marker.setLatLng([from.lat + (to[0] - from.lat) * k, from.lng + (to[1] - from.lng) * k]);
    if (k < 1) frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
}

function showMap(lat, lng) {
  const box = $("#trackMap");
  box.hidden = false;
  if (!window.L) return setState("Tu pedido está en camino", "No pudimos cargar el mapa. Actualizá la página.");
  if (!map) {
    map = window.L.map(box, { zoomControl: true }).setView([lat, lng], 15);
    window.L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
    }).addTo(map);
    const icon = window.L.divIcon({ className: "track-pin", html: '<svg><use href="#ic-shipping_truck" /></svg>', iconSize: [42, 42], iconAnchor: [21, 21] });
    marker = window.L.marker([lat, lng], { icon, keyboard: false }).addTo(map);
    return;
  }
  map.invalidateSize();
  glide([lat, lng]);
  if (!map.getBounds().pad(-0.2).contains([lat, lng])) map.panTo([lat, lng]);
}

function paint(t) {
  $("#trackForm").hidden = !!t;
  $("#trackMap").hidden = !(t && t.live);
  if (!t) {
    finished = true;
    return setState("No encontramos ese seguimiento", "Revisá el número de pedido y el código que te llegó por correo.");
  }
  if (t.status === "entregado") {
    finished = true;
    return setState("Tu pedido fue entregado", t.delivered_at ? `Entregado el ${fmtDateTime(t.delivered_at)}. ¡Gracias por tu compra!` : "¡Gracias por tu compra!");
  }
  if (t.status === "cancelado") {
    finished = true;
    return setState("Pedido cancelado", "Si tenés dudas, escribinos.");
  }
  if (t.live) {
    setState("Tu pedido está en camino", `Ubicación actualizada ${ageLabel(t.age_seconds)}.`);
    return showMap(t.lat, t.lng);
  }
  setState("Tu pedido sale pronto", "Apenas salgamos vas a ver el recorrido en este mapa. Dejá la página abierta.");
}

async function refresh() {
  if (asking || finished) return;
  asking = true;
  const { data, error } = await sb.rpc("get_private_tracking", { p_number: number, p_code: code });
  asking = false;
  if (error) return setState("No pudimos actualizar", "Revisá tu conexión. Reintentamos en unos segundos.");
  paint(data);
  if (finished) clearInterval(timer);
}

$("#trackForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const n = parseOrderNumber($("#trackNumber").value);
  const c = normalizeCode($("#trackCode").value);
  if (!n || !isPrivateCode(c)) return setState("Revisá los datos", "El pedido es como CS-123 y el código como CSE-ABCD2345.");
  location.href = trackingPath(n, c);
});

if (number && isPrivateCode(code)) {
  $("#trackForm").hidden = true;
  setState("Buscando tu envío…", "");
  loading(refresh());
  // Con la pestaña oculta no se consulta
  timer = setInterval(() => document.visibilityState === "visible" && refresh(), POLL);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && refresh());
}
