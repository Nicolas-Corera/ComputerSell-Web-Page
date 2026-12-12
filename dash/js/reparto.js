// Vista "Reparto": los envíos propios despachados y la ubicación en vivo del
// celular del dueño. La página tiene que quedar abierta con la pantalla
// prendida: el navegador no manda ubicación en segundo plano.
import { ORDERS, deliveryStart, deliveryPing, deliveryStop, setOrderStatus } from "./data.js";
import { distanceMeters, ageLabel } from "/assets/js/core/private-tracking.js";

const SEND_EVERY = 10000; // ms
const SEND_MOVE = 25; // metros
const MAX_ACCURACY = 150; // metros: peor que esto no sirve para el mapa

export function initDelivery({ root, badge, toast, errText, confirmModal, trackingLink, copyText }) {
  const { escapeHtml } = window.CS;
  const trip = { ids: [], watch: null, timer: null, wake: null, fix: null, sent: null, sentAt: 0, sending: false, status: "" };
  const unchecked = new Set();
  let rendered = false;

  const pending = () => ORDERS.filter((o) => o.status === "enviado" && o.carrier === "propio").sort((a, b) => a.number - b.number);
  const active = () => trip.watch !== null;

  function paintStatus() {
    const el = root.querySelector("#repartoStatus");
    if (!el) return;
    const last = trip.sentAt ? `Última posición enviada ${ageLabel((Date.now() - trip.sentAt) / 1000)}.` : "Buscando la ubicación…";
    el.textContent = trip.status || last;
  }

  function render() {
    rendered = true;
    const list = pending();
    badge.textContent = list.length || "";
    const cards = list
      .map((o) => {
        const phone = String(o.customer.phone || "").replace(/[^\d+]/g, "");
        const onTrip = trip.ids.includes(o.uuid);
        return `
        <article class="reparto-card${onTrip ? " is-live" : ""}" data-id="${escapeHtml(o.uuid)}">
          <label class="reparto-head">
            <input type="checkbox" ${active() ? (onTrip ? "checked disabled" : "disabled") : unchecked.has(o.uuid) ? "" : "checked"} />
            <strong>${escapeHtml(o.id)} · ${escapeHtml(o.customer.name)}</strong>
          </label>
          <p>${escapeHtml(o.customer.address)}</p>
          <div class="reparto-actions">
            <a class="btn btn-ghost is-sm" href="https://www.google.com/maps/dir/?api=1&amp;destination=${encodeURIComponent(o.customer.address)}" target="_blank" rel="noopener">Cómo llegar</a>
            ${phone ? `<a class="btn btn-ghost is-sm" href="tel:${escapeHtml(phone)}">Llamar</a>` : ""}
            <button class="btn btn-ghost is-sm" type="button" data-copy>Copiar link</button>
            <button class="btn btn-secondary is-sm" type="button" data-done>Entregado</button>
          </div>
        </article>`;
      })
      .join("");

    root.innerHTML = `
      <div class="reparto-bar">
        ${
          active()
            ? '<button class="btn btn-danger reparto-main" type="button" id="repartoStop">Terminar reparto</button>'
            : `<button class="btn btn-secondary reparto-main" type="button" id="repartoStart" ${list.length ? "" : "disabled"}>Salgo con estos pedidos</button>`
        }
        ${
          active()
            ? `<p class="reparto-status" id="repartoStatus"></p>
               <p class="reparto-warn">Dejá esta página abierta y la pantalla prendida. Si bloqueás el celular o cambiás de app (Maps, WhatsApp), tu punto se congela hasta que vuelvas.</p>`
            : `<p class="reparto-status">El cliente te ve en el mapa solo entre que tocás "Salgo" y que marcás el pedido como entregado. Si salís con varios, cada uno ve todo el recorrido.</p>`
        }
      </div>
      ${cards || '<p class="reparto-status">No hay envíos propios despachados. Despachá un pedido desde Órdenes con "Envío propio".</p>'}`;
    paintStatus();
  }

  // ---------- Ubicación ----------
  async function send() {
    const fix = trip.fix;
    if (!active() || !fix || trip.sending) return;
    trip.sending = true;
    try {
      const n = await deliveryPing(trip.ids, fix);
      trip.sent = fix;
      trip.sentAt = Date.now();
      trip.status = "";
      if (!n) {
        await stop(false);
        toast("El reparto ya no está activo.");
      }
    } catch (err) {
      trip.status = errText(err, "No se pudo enviar la ubicación. Se reintenta solo.");
    } finally {
      trip.sending = false;
      paintStatus();
    }
  }

  function onPosition(p) {
    const { latitude: lat, longitude: lng, accuracy } = p.coords;
    if (accuracy > MAX_ACCURACY) {
      trip.status = `Señal de GPS débil (±${Math.round(accuracy)} m). Esperando mejor precisión…`;
      return paintStatus();
    }
    trip.fix = { lat, lng, accuracy };
    if (!trip.sent || distanceMeters(trip.sent, trip.fix) > SEND_MOVE) send();
  }

  function onError(err) {
    trip.status = err.code === 1 ? "No diste permiso de ubicación. Habilitalo en el navegador." : "No se pudo leer la ubicación. Revisá que el GPS esté prendido.";
    paintStatus();
  }

  async function keepAwake() {
    if (!active() || !navigator.wakeLock || document.visibilityState !== "visible") return;
    try {
      trip.wake = await navigator.wakeLock.request("screen");
    } catch (e) {
      /* sin permiso (batería baja): queda el aviso en pantalla */
    }
  }
  document.addEventListener("visibilitychange", () => {
    keepAwake();
    if (document.visibilityState === "visible") send();
  });

  async function start() {
    if (!navigator.geolocation) return toast("Este navegador no permite compartir la ubicación.", "bad");
    const ids = pending().map((o) => o.uuid).filter((id) => !unchecked.has(id));
    if (!ids.length) return toast("Elegí al menos un pedido.", "bad");
    try {
      await deliveryStart(ids);
    } catch (err) {
      return toast(errText(err), "bad");
    }
    Object.assign(trip, { ids, fix: null, sent: null, sentAt: 0, status: "" });
    trip.watch = navigator.geolocation.watchPosition(onPosition, onError, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
    // Quieto en un semáforo watchPosition no avisa: se reenvía la última para
    // que el cliente vea que el dato está fresco
    trip.timer = setInterval(() => {
      if (Date.now() - trip.sentAt >= SEND_EVERY) send();
      paintStatus();
    }, 2000);
    keepAwake();
    render();
  }

  async function stop(remote = true) {
    if (!active()) return;
    navigator.geolocation.clearWatch(trip.watch);
    clearInterval(trip.timer);
    if (trip.wake) trip.wake.release().catch(() => {});
    Object.assign(trip, { ids: [], watch: null, timer: null, wake: null, status: "" });
    render();
    if (!remote) return;
    try {
      await deliveryStop();
    } catch (err) {
      toast(errText(err), "bad");
    }
  }

  async function deliver(order, button) {
    const ok = await confirmModal({ title: `Entregar ${order.id}`, text: "Se marca como entregado y el cliente deja de verte en el mapa.", okText: "Entregado" });
    if (!ok) return;
    button.disabled = true;
    try {
      await setOrderStatus(order, "entregado");
      trip.ids = trip.ids.filter((id) => id !== order.uuid);
      if (active() && !trip.ids.length) await stop(false);
      toast(`${order.id}: entregado`, "ok");
    } catch (err) {
      toast(errText(err), "bad");
      button.disabled = false;
    }
  }

  root.addEventListener("click", (e) => {
    if (e.target.closest("#repartoStart")) return start();
    if (e.target.closest("#repartoStop")) return stop();
    const card = e.target.closest(".reparto-card");
    const order = card && ORDERS.find((o) => o.uuid === card.dataset.id);
    if (!order) return;
    if (e.target.closest("[data-copy]")) return copyText(trackingLink(order, order.tracking), "Link copiado");
    const done = e.target.closest("[data-done]");
    if (done) deliver(order, done);
  });
  root.addEventListener("change", (e) => {
    const card = e.target.closest(".reparto-card");
    if (card) unchecked[e.target.checked ? "delete" : "add"](card.dataset.id);
  });

  // Cambiaron las órdenes: el contador del menú siempre; la lista si ya se abrió
  function refresh() {
    trip.ids = trip.ids.filter((id) => pending().some((o) => o.uuid === id));
    if (active() && !trip.ids.length) stop(false);
    if (rendered) render();
    else badge.textContent = pending().length || "";
  }
  refresh();

  return { render, refresh };
}
