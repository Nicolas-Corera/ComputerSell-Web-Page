// Página de pago (checkout): datos personales, envío, medio de pago con
// tarjeta animada y resumen lateral con envío + recargo + total.
// Requiere sesión.
//
// El envío (por peso y provincia) se calcula con window.CSPricing
// (assets/js/core/pricing.js, tarifas en assets/js/config/). El recargo de la
// tarjeta depende del costo y del margen de cada producto, que el navegador no
// ve: lo calcula el servidor (POST /api/orders/quote) para cada opción de pago
// y cuotas. El backend usa el mismo código para crear la orden, así que lo que
// se ve acá es lo que se cobra. Se recalcula al cambiar provincia, medio de
// pago o cuotas.
//
// Tarjeta (crédito/débito): Mercado Pago Checkout API. El número, vencimiento
// y CVV son Secure Fields del SDK (iframes de MP: los datos nunca pasan por
// acá). Al pagar se crea un token y se manda a /api/mp/pay, que crea la orden
// (place_order valida stock y precios en la base) y cobra con la API de Orders.
// Transferencia: /api/orders/transfer crea el pedido ANTES de que el cliente
// transfiera (reserva el stock y fija el total). Recién ahí se muestran los
// datos de la cuenta (seller_private solo los da con un pedido pendiente) y se
// sube el comprobante, acá o después desde el detalle del pedido.
import {
  sb,
  requireAuth,
  getProfile,
  getSellerPrivate,
  loading,
  toCard,
} from "../core/supabase.js";
import { refreshCart } from "../core/catalog.js";
import { saveCheckoutDraft, askPush } from "../core/notifications.js";
import { uploadReceipt, receiptProblem } from "../core/receipts.js";

loading(async function () {
  const { formatPrice, escapeHtml, toast } = window.CS;
  const store = window.CartStore;
  const ENV = window.CS_ENV || {};
  const Pricing = window.CSPricing;
  // Medios de pago y su recargo (assets/js/config/payment-rates.js)
  const PAYMENT = Pricing.PAYMENT;
  // Pago con tarjeta (Mercado Pago). Para apagarlo: false acá, api/mp -> api/_mp
  // y el SDK comentado en pago.html (solo transferencia).
  const CARD_ENABLED = true;

  const user = await requireAuth();
  if (!user) return;
  const profile = await getProfile();

  // Cuenta para la transferencia: no está en el HTML público. seller_private()
  // la devuelve solo con un pedido por transferencia pendiente: se pide
  // después de crear el pedido (showTransferNext).
  const COPYABLE = new Set(["cbu", "alias"]);
  const COPY_MSG = {
    cbu: "CBU copiado",
    alias: "Alias copiado",
  };

  function fillBankData(bank, total) {
    document.querySelectorAll("#bankData [data-bank]").forEach((dd) => {
      const key = dd.dataset.bank;
      const val = key === "amount" ? "$" + formatPrice(total) : bank[key];
      dd.textContent = val || "—";
      if (val && COPYABLE.has(key)) {
        dd.dataset.value = val;
        dd.dataset.copy = "1";
        dd.title = "Click para copiar";
        dd.tabIndex = 0;
        dd.setAttribute("role", "button");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "copyBtn";
        btn.setAttribute("aria-label", "Copiar " + key.toUpperCase());
        btn.innerHTML = '<svg aria-hidden="true"><use href="#ic-content_copy" /></svg>';
        dd.appendChild(btn);
      }
    });
  }

  const bankEl = document.getElementById("bankData");

  bankEl.addEventListener("click", async (e) => {
    const dd = e.target.closest("dd[data-copy]");
    if (!dd) return;
    try {
      await navigator.clipboard.writeText(dd.dataset.value);
      toast(COPY_MSG[dd.dataset.bank] || "Copiado");
    } catch {
      toast("No se pudo copiar", "bad");
    }
  });
  bankEl.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches("dd[data-copy]")) {
      e.preventDefault();
      e.target.click();
    }
  });
  const cartRows = (await refreshCart()).map(toCard); // precio/stock del carrito al día (solo esos productos)
  // Entrega, peso, envío gratis y cuotas sin interés de cada producto (panel)
  const productInfo = (id) => cartRows.find((c) => c.id === id) || {};

  // Tiempo de entrega por producto (panel): el pedido llega con el más lento
  const DELIVERY = {
    "24-48hs": { rank: 0, label: "Llega en 24/48 hs hábiles" },
    "3-5": { rank: 1, label: "Llega en 3 a 5 días hábiles" },
    "7-10": { rank: 2, label: "Llega en 7 a 10 días hábiles" },
    "a-pedido": {
      rank: 3,
      label: "A pedido: te contactamos para coordinar la entrega",
    },
  };

  // ---------- DOM ----------
  const checkout = document.getElementById("checkout");
  const empty = document.getElementById("checkoutEmpty");
  const success = document.getElementById("checkoutSuccess");
  const form = document.getElementById("checkoutForm");

  // Datos del perfil precargados (solo los campos vacíos)
  if (profile) {
    const addr = profile.address || {};
    const fill = {
      nombre: profile.first_name,
      apellido: profile.last_name,
      email: profile.email,
      telefono: profile.phone,
      dni: addr.dni,
      calle: addr.calle,
      numero: addr.numero,
      piso: addr.piso,
      cp: addr.cp,
      ciudad: addr.ciudad,
      provincia: addr.provincia,
    };
    const formats = { phone: CS.formatPhone, dni: CS.formatDni };
    Object.entries(fill).forEach(([k, v]) => {
      const el = form.elements[k];
      if (!el || el.value || !v) return;
      // La provincia del perfil solo se usa si es una de las opciones
      if (el.tagName === "SELECT" && !Array.from(el.options).some((o) => o.value === v)) return;
      el.value = formats[el.dataset.format]
        ? formats[el.dataset.format](v)
        : el.hasAttribute("data-titlecase")
          ? titleCase(String(v))
          : v;
    });
  }
  const countEl = document.getElementById("payCount");
  const shippingHint = document.getElementById("shippingHint");

  const summaryItems = document.getElementById("summaryItems");
  const sumSubtotal = document.getElementById("sumSubtotal");
  const sumShipping = document.getElementById("sumShipping");
  const sumCardLine = document.getElementById("sumCardLine");
  const sumCard = document.getElementById("sumCard");
  const sumTotal = document.getElementById("sumTotal");
  const sumCuotas = document.getElementById("sumCuotas");
  const payBtn = document.getElementById("payBtn");
  const transferSteps = document.getElementById("transferSteps");

  const tabs = Array.from(document.querySelectorAll(".payTab"));
  const panels = Array.from(document.querySelectorAll(".payPanel"));
  const cuotasField = document.getElementById("cuotasField");
  const cuotasSelect = document.getElementById("cuotas");
  const provinceSelect = document.getElementById("provincia");

  const state = {
    method: "transferencia",
    completed: false,
    // Tarjeta detectada por Mercado Pago a partir del BIN
    bin: "",
    paymentMethod: null, // {id, name, payment_type_id, settings...}
    testMode: false, // credenciales de prueba de Mercado Pago: se muestran cuotas aunque tengan interés
    cardTables: null, // recargo de cada opción con tarjeta, envío regional y nacional (lo calcula el servidor)
    cardKey: "", // carrito para el que se calcularon
    cardAsked: "", // ... y el de la consulta en curso
    installmentPlans: [], // payer_costs de MP para el BIN y el monto actual
    installmentsAmount: 0, // monto con el que se pidieron las cuotas
    fields: { number: false, expiry: false, cvv: false }, // validez de los secure fields
    processing: false, // pago en curso: el botón queda bloqueado hasta que termine
  };

  // Ítems del carrito con lo que necesita el cálculo: peso, envío gratis y
  // cuotas sin interés salen del catálogo al día
  function pricingItems() {
    return store.getItems().map((it) => {
      const p = productInfo(it.id);
      return {
        price: it.price,
        transferPrice: it.transferPrice || 0,
        qty: it.qty,
        weight: p.weight ?? 0,
        weightUnit: p.weightUnit || "kg",
        freeShipping: p.freeShipping ?? it.freeShipping,
        installments: p.installments ?? it.installments ?? 0,
      };
    });
  }

  const selectedInstallments = () =>
    state.method === "credito" ? parseInt(cuotasSelect.value, 10) || 1 : 1;

  // Tiempo de entrega del pedido: el más lento de los productos
  function deliveryInfo() {
    const items = store.getItems();
    let slowest = DELIVERY["24-48hs"];
    items.forEach((it) => {
      const d = DELIVERY[productInfo(it.id).delivery || it.delivery];
      if (d && d.rank > slowest.rank) slowest = d;
    });
    return slowest;
  }

  // ---------- Resumen ----------
  // {subtotal, shipping (null = falta provincia), cardSurcharge, base, installments, total...}
  function totals() {
    return Pricing.quote({
      items: pricingItems(),
      province: provinceSelect.value,
      method: state.method,
      installments: selectedInstallments(),
      card: cardTable(),
    });
  }

  // ---------- Recargo de la tarjeta (lo calcula el servidor) ----------
  // Se pide una sola vez por carrito, apenas se abre el checkout, con el envío
  // regional y el nacional: al elegir la provincia solo se escoge una de las
  // dos tablas (sin esperar al servidor). La respuesta trae todas las opciones
  // de medio de pago y cuotas.
  const cardKey = () => JSON.stringify(store.getItems().map((it) => [it.id, it.qty]));

  // Tabla de la provincia elegida (null mientras no llega o falta la provincia)
  function cardTable() {
    const t = state.cardKey === cardKey() ? state.cardTables : null;
    const province = provinceSelect.value;
    if (!t || !province) return null;
    return Pricing.isRegional(province) ? t.regional : t.national;
  }

  let cardTimer = null;
  function refreshCardTable() {
    const key = cardKey();
    if (store.getItems().length === 0 || key === state.cardKey || key === state.cardAsked) return;
    state.cardAsked = key;
    clearTimeout(cardTimer);
    cardTimer = setTimeout(async () => {
      let tables = null;
      try {
        const { data: sess } = await sb.auth.getSession();
        if (!sess || !sess.session) throw new Error("sin sesión");
        const res = await fetch("/api/orders/quote", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + sess.session.access_token,
          },
          body: JSON.stringify({ items: cartItems() }),
        });
        const out = await res.json().catch(() => ({}));
        if (res.ok && out.regional && out.national) {
          tables = out;
          state.testMode = !!out.testMode;
        }
        else console.error("[quote]", res.status, out.error);
      } catch (e) {
        console.error("[quote]", e);
      }
      if (state.cardAsked !== key) return; // mientras tanto cambió el carrito
      state.cardAsked = "";
      state.cardKey = tables ? key : "";
      state.cardTables = tables;
      if (!tables) toast("No pudimos calcular el total con tarjeta. Probá de nuevo.", "bad");
      renderSummary();
    }, 100);
  }

  function bump(el) {
    el.classList.remove("is-bump");
    void el.offsetWidth;
    el.classList.add("is-bump");
  }

  function renderSummary() {
    setInstallmentOptions(); // los montos de cada cuota dependen del envío
    const items = store.getItems();
    const t = totals();

    summaryItems.innerHTML = items
      .map(
        (it) => `
        <li class="summaryItem">
          <div class="summaryItem-img">
            ${it.image ? `<img src="${escapeHtml(it.image)}" alt=""${it.imageStyle ? ` style="${escapeHtml(it.imageStyle)}"` : ""} />` : ""}
          </div>
          <div class="summaryItem-body">
            <span class="summaryItem-name">${escapeHtml(it.name)}</span>
            <span class="summaryItem-qty">x${it.qty}</span>
          </div>
          <span class="summaryItem-price">${formatPrice(Pricing.unitPrice(it, state.method) * it.qty)}</span>
        </li>`,
      )
      .join("");

    sumSubtotal.textContent = formatPrice(t.subtotal);

    // Envío: según provincia y peso (falta la provincia / gratis / monto)
    const noProvince = t.shipping === null;
    const shippingText = noProvince
      ? "Elegí tu provincia"
      : t.shipping
        ? formatPrice(t.shipping)
        : "Gratis";
    sumShipping.classList.toggle("is-none", noProvince || t.shipping === 0);
    sumShipping.textContent = shippingText;
    shippingHint.textContent = `Envío a domicilio · ${deliveryInfo().label} · ${noProvince ? "Elegí tu provincia para calcular el costo" : t.shipping ? "$" + shippingText : "Gratis"}`;

    // Recargo de la tarjeta (un solo renglón: ya incluye todo, también las cuotas)
    sumCardLine.hidden = !PAYMENT[state.method].card;
    sumCard.textContent = t.pending ? "—" : formatPrice(t.cardSurcharge);

    // Total final. Sin provincia no hay total (falta el envío); con tarjeta,
    // hasta que llega el recargo del servidor tampoco
    const noTotal = noProvince || t.pending;
    sumTotal.textContent = noTotal ? "—" : formatPrice(t.total);
    bump(sumTotal);

    if (t.installments > 1 && !noTotal) {
      sumCuotas.hidden = false;
      sumCuotas.textContent = `${t.installments}x $${formatPrice(Math.round(t.total / t.installments))}`;
    } else {
      sumCuotas.hidden = true;
    }

    if (CARD_ENABLED) refreshCardTable();

    if (!state.processing)
      payBtn.textContent = noTotal
        ? "Confirmar pedido"
        : state.method === "transferencia"
          ? `Confirmar pedido · $${formatPrice(t.total)}`
          : `Pagar $${formatPrice(t.total)}`;
    updatePayButton();
    syncSummarySheet();
    if (
      state.method === "credito" &&
      state.bin &&
      state.installmentsAmount !== t.base
    )
      refreshInstallments();
  }

  // ---------- Resumen desplegable desde abajo (móvil/tablet) ----------
  // En < 992px el resumen queda arriba del formulario y desaparece al scrollear.
  // Cuando sale de la vista se muestra una barra fija abajo con el total; la
  // flecha despliega hacia arriba una copia del resumen (se mantiene en sync
  // en cada renderSummary).
  const summaryEl = document.querySelector(".checkout-summary");
  const sheet = document.getElementById("summarySheet");
  const sheetBody = document.getElementById("summarySheetBody");
  const sheetToggle = document.getElementById("summarySheetToggle");
  const sheetTotal = document.getElementById("summarySheetTotal");
  const sheetBackdrop = document.getElementById("summarySheetBackdrop");

  function syncSummarySheet() {
    if (!sheet || !summaryEl) return;
    // Copia sin ids para no duplicarlos en el documento
    sheetBody.innerHTML = summaryEl.innerHTML.replace(/\sid="[^"]*"/g, "");
    sheetTotal.textContent = sumTotal.textContent;
  }

  function setSheetExpanded(expanded) {
    if (!sheet) return;
    sheet.classList.toggle("is-expanded", expanded);
    sheetToggle.setAttribute("aria-expanded", String(expanded));
    sheetBackdrop.classList.toggle("is-visible", expanded);
  }

  function setSheetVisible(visible) {
    if (!sheet) return;
    sheet.classList.toggle("is-visible", visible);
    sheet.setAttribute("aria-hidden", String(!visible));
    document.body.classList.toggle("summary-sheet-visible", visible);
    if (!visible) setSheetExpanded(false);
  }

  if (sheet && summaryEl) {
    sheetToggle.addEventListener("click", () => {
      setSheetExpanded(!sheet.classList.contains("is-expanded"));
    });
    sheetBackdrop.addEventListener("click", () => setSheetExpanded(false));
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") setSheetExpanded(false);
    });

    // Se muestra solo cuando el resumen quedó por encima del viewport
    // (y el checkout sigue visible: no en el estado vacío ni en el de éxito)
    function updateSheetVisibility() {
      const scrolledPast = summaryEl.getBoundingClientRect().bottom < 0;
      setSheetVisible(scrolledPast && !checkout.hidden);
    }
    window.addEventListener("scroll", updateSheetVisibility, { passive: true });
    window.addEventListener("resize", updateSheetVisibility);
    updateSheetVisibility();
  }

  // ---------- Mayúscula inicial en cada palabra ----------
  // "juan perez" -> "Juan Perez" (también después de ' y -)
  function titleCase(str) {
    return str
      .toLowerCase()
      .replace(/(^|[\s'-])([a-zà-ÿ])/g, (m, sep, ch) => sep + ch.toUpperCase());
  }

  // Nombre, apellido, calle y ciudad (inputs con data-titlecase)
  form.querySelectorAll("input[data-titlecase]").forEach((input) => {
    input.addEventListener("input", () => {
      const caret = input.selectionStart;
      input.value = titleCase(input.value);
      if (caret !== null) input.setSelectionRange(caret, caret);
    });
  });

  // ---------- Tabs de medio de pago ----------
  // Los campos seguros de MP conservan lo escrito al cambiar entre crédito y
  // débito (misma tarjeta, distinto recargo); solo se reinician las cuotas.
  function setMethod(method) {
    if (method === state.method) return;
    if (!CARD_ENABLED && PAYMENT[method].card) return;
    state.method = method;
    const isCard = PAYMENT[method].card;
    cuotasSelect.value = "1";
    preview.classList.remove("is-flipped");
    delete preview.dataset.focus;

    tabs.forEach((tab) => {
      tab.classList.toggle("is-active", tab.dataset.method === method);
    });
    panels.forEach((panel) => {
      const active = panel.dataset.panel === (isCard ? "card" : method);
      panel.classList.toggle("is-active", active);
      panel.querySelectorAll("input, select").forEach((el) => {
        el.disabled = !active;
      });
    });

    transferSteps.hidden = isCard;
    cuotasField.hidden = method !== "credito";
    cuotasSelect.disabled = method !== "credito";
    checkCardType();
    if (method === "credito" && state.bin) refreshInstallments();
    renderSummary();
  }

  tabs.forEach((tab) => {
    tab.addEventListener("click", () => setMethod(tab.dataset.method));
  });
  cuotasSelect.addEventListener("change", renderSummary);
  provinceSelect.addEventListener("change", renderSummary);

  // Bajada de cada pestaña: solo las cuotas que admite el carrito (sin porcentajes)
  function renderTabs() {
    if (!CARD_ENABLED) {
      // Solo transferencia: sin pestañas, el medio de pago va como texto
      document.getElementById("payMethodOnly").hidden = false;
      document.querySelector(".payTabs").hidden = true;
      return;
    }
    const maxCuotas = Math.max(
      ...Pricing.installmentOptions(Pricing.maxInstallments(pricingItems())),
    );
    tabs.forEach((tab) => {
      tab.querySelector("small").textContent =
        tab.dataset.method === "credito" && maxCuotas > 1
          ? `hasta ${maxCuotas} cuotas`
          : "";
    });
  }

  // ---------- Tarjeta animada ----------
  const preview = document.getElementById("cardPreview");
  const brandEl = document.getElementById("cardBrand");
  const backBrandEl = document.getElementById("cardBackBrand");
  const numberEl = document.getElementById("cardNumberPreview");
  const nameEl = document.getElementById("cardNamePreview");
  const expiryEl = document.getElementById("cardExpiryPreview");
  const cvvEl = document.getElementById("cardCvvPreview");
  const inName = document.getElementById("cardName");

  // Marca (id de medio de pago de MP) -> estilo del logo en la tarjeta
  function brandKey(id) {
    if (/visa/.test(id)) return "visa";
    if (/master|maestro/.test(id)) return "mastercard";
    if (/amex/.test(id)) return "amex";
    return id ? "other" : "";
  }

  // Reemplaza el texto marcando como "nuevos" los caracteres que cambiaron
  function setAnimatedText(el, text, placeholder) {
    const prev = el.dataset.value || "";
    const value = text || placeholder;
    el.classList.toggle("is-placeholder", !text);
    el.innerHTML = "";
    value.split("").forEach((ch, i) => {
      const span = document.createElement("span");
      span.textContent = ch;
      if (text && prev[i] !== ch) span.classList.add("is-new");
      el.appendChild(span);
    });
    el.dataset.value = text || "";
  }

  // Preview del número: el SDK solo expone el BIN (primeros dígitos); el
  // resto se muestra como "#" hasta que el campo es válido y ahí como "•"
  function renderNumber() {
    const pm = state.paymentMethod;
    const key = brandKey(pm ? pm.id : "");
    brandEl.className =
      "cardPreview-brand" + (key ? ` is-visible brand-${key}` : "");
    brandEl.textContent = key === "other" ? pm.name : "";
    backBrandEl.textContent = pm ? pm.name.toUpperCase() : "";

    const setting = pm && pm.settings && pm.settings[0];
    const length =
      (setting && setting.card_number && setting.card_number.length) || 16;
    const template = length === 15 ? [4, 6, 5] : [4, 4, 4, 4];
    const digits = state.bin;
    const prev = numberEl.dataset.value || "";
    numberEl.innerHTML = "";
    let idx = 0;
    template.forEach((len) => {
      const group = document.createElement("span");
      group.className = "cardPreview-group";
      for (let i = 0; i < len; i++) {
        const span = document.createElement("span");
        const ch = digits[idx];
        span.textContent = ch || (state.fields.number ? "•" : "#");
        if (!ch) span.classList.add("is-placeholder");
        else if (prev[idx] !== ch) span.classList.add("is-new");
        group.appendChild(span);
        idx++;
      }
      numberEl.appendChild(group);
    });
    numberEl.dataset.value = digits;

    if (digits && !prev) preview.classList.add("is-shine");
    if (!digits) preview.classList.remove("is-shine");
  }

  function renderName() {
    const caret = inName.selectionStart;
    const clean = inName.value.replace(/[^a-zA-ZÀ-ÿ\s'.-]/g, "").slice(0, 26);
    inName.value = titleCase(clean);
    if (caret !== null) inName.setSelectionRange(caret, caret);
    setAnimatedText(
      nameEl,
      inName.value.trim().toUpperCase(),
      "NOMBRE APELLIDO",
    );
  }

  // Vencimiento y CVV viven en iframes de MP: se muestran enmascarados cuando son válidos
  function renderExpiry() {
    setAnimatedText(expiryEl, state.fields.expiry ? "••/••" : "", "MM/AA");
  }

  function renderCvv() {
    const setting =
      state.paymentMethod &&
      state.paymentMethod.settings &&
      state.paymentMethod.settings[0];
    const len =
      (setting && setting.security_code && setting.security_code.length) || 3;
    setAnimatedText(
      cvvEl,
      state.fields.cvv ? "•".repeat(len) : "",
      "•".repeat(len),
    );
  }

  inName.addEventListener("input", renderName);
  inName.addEventListener("focus", () => {
    preview.dataset.focus = "name";
    preview.classList.remove("is-flipped");
  });
  inName.addEventListener("blur", () => delete preview.dataset.focus);

  // ---------- Mercado Pago: Secure Fields + medios de pago + cuotas ----------
  const secureEls = {
    number: document.getElementById("mpCardNumber"),
    expiry: document.getElementById("mpCardExpiry"),
    cvv: document.getElementById("mpCardCvv"),
  };
  const cuotasHint = document.getElementById("cuotasHint");
  const typeWarn = document.getElementById("cardTypeWarn");
  const typeWarnText = document.getElementById("cardTypeWarnText");
  const typeSwitch = document.getElementById("cardTypeSwitch");
  const mpErrorEl = document.getElementById("mpError");

  let mp = null;
  const secure = {};

  const FIELD_STYLE = {
    color: "#f2f4f6",
    placeholderColor: "rgba(160, 165, 172, 0.55)",
    fontFamily: "Montserrat",
    fontSize: "14px",
    height: "46px",
    padding: "0",
  };
  const FIELD_FONTS = [
    {
      src: "https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600&display=swap",
    },
  ];

  function mountSecureFields() {
    const defs = [
      ["number", "cardNumber", "0000 0000 0000 0000"],
      ["expiry", "expirationDate", "MM/AA"],
      ["cvv", "securityCode", "CVV"],
    ];
    defs.forEach(([key, type, placeholder]) => {
      const opts = {
        placeholder,
        style: FIELD_STYLE,
        customFonts: FIELD_FONTS,
        ariaRequired: true,
      };
      if (type === "expirationDate") opts.mode = "short";
      if (type === "cardNumber") opts.enableLuhnValidation = true;
      const field = mp.fields.create(type, opts).mount(secureEls[key].id);
      secure[key] = field;

      field.on("focus", () => {
        secureEls[key].classList.add("is-focus");
        preview.dataset.focus = key;
        preview.classList.toggle("is-flipped", key === "cvv");
      });
      field.on("blur", () => {
        secureEls[key].classList.remove("is-focus");
        delete preview.dataset.focus;
        preview.classList.remove("is-flipped");
      });
      field.on("validityChange", (ev) => {
        const valid = !ev.errorMessages || ev.errorMessages.length === 0;
        state.fields[key] = valid;
        secureEls[key].classList.toggle("is-valid", valid);
        secureEls[key].classList.toggle(
          "is-invalid",
          !valid && form.classList.contains("is-submitted"),
        );
        if (key === "number") renderNumber();
        if (key === "expiry") renderExpiry();
        if (key === "cvv") renderCvv();
      });
      field.on("error", (ev) => console.warn("[mp field]", key, ev));
    });

    // BIN válido -> medio de pago (marca, tipo crédito/débito, largo del CVV) y cuotas
    secure.number.on("binChange", async ({ bin }) => {
      state.bin = bin || "";
      if (!bin) {
        state.paymentMethod = null;
        state.installmentPlans = [];
        setInstallmentOptions();
        renderNumber();
        renderCvv();
        checkCardType();
        renderSummary();
        return;
      }
      try {
        const { results } = await mp.getPaymentMethods({ bin });
        const pm = results && results[0];
        state.paymentMethod = pm || null;
        if (pm && pm.settings && pm.settings[0]) {
          secure.number.update({ settings: pm.settings[0].card_number });
          secure.cvv.update({ settings: pm.settings[0].security_code });
        }
      } catch (e) {
        console.error("[mp] getPaymentMethods", e);
        state.paymentMethod = null;
      }
      renderNumber();
      renderCvv();
      checkCardType();
      await refreshInstallments();
      renderSummary();
    });
  }

  // Si la tarjeta es de otro tipo que la pestaña elegida (crédito/débito) se avisa
  function checkCardType() {
    const pm = state.paymentMethod;
    const want =
      state.method === "credito"
        ? "credit_card"
        : state.method === "debito"
          ? "debit_card"
          : "";
    // Las prepagas se cobran como débito
    const type =
      pm && pm.payment_type_id === "prepaid_card"
        ? "debit_card"
        : pm && pm.payment_type_id;
    const mismatch = !!(want && type && type !== want);
    typeWarn.hidden = !mismatch;
    if (mismatch) {
      const isCredit = type === "credit_card";
      typeWarnText.textContent = `${pm.name} es una tarjeta de ${isCredit ? "crédito" : "débito"}. Elegí "Tarjeta de ${isCredit ? "crédito" : "débito"}" para pagar con ella.`;
      typeSwitch.textContent = `Cambiar a ${isCredit ? "crédito" : "débito"}`;
      typeSwitch.onclick = () => setMethod(isCredit ? "credito" : "debito");
    }
    updatePayButton();
    return !mismatch;
  }

  // Opciones de cuotas (estilo Mercado Libre): valor de cada cuota y total,
  // con el recargo ya incluido; nunca el porcentaje ni cómo se compone.
  // Las cuotas que se ofrecen son las que admiten los productos del carrito
  // (check del panel), hasta el máximo de assets/js/config/installment-rates.js.
  // Si ya se conoce la tarjeta, quedan solo las cuotas que Mercado Pago admite
  // para ese BIN sin sumarle interés propio al comprador (si no, pagaría más
  // de lo que se le muestra acá).
  function setInstallmentOptions() {
    const current = parseInt(cuotasSelect.value, 10) || 1;
    const items = pricingItems();
    const max = Pricing.maxInstallments(items);
    const supported = state.testMode
      ? []
      : state.installmentPlans
          .filter((p) => !p.installment_rate)
          .map((p) => p.installments);
    const list = Pricing.installmentOptions(max).filter(
      (n) => n === 1 || !supported.length || supported.includes(n),
    );
    const card = cardTable();
    cuotasSelect.innerHTML = "";
    list.forEach((n) => {
      const q = Pricing.quote({
        items,
        province: provinceSelect.value,
        method: "credito",
        installments: n,
        card,
      });
      const opt = document.createElement("option");
      opt.value = String(n);
      opt.textContent = q.pending
        ? `${n}x`
        : n === 1
          ? `1x $${formatPrice(q.total)}`
          : `${n}x $${formatPrice(Math.round(q.total / n))} → Total $${formatPrice(q.total)}`;
      cuotasSelect.appendChild(opt);
    });
    cuotasSelect.value = list.includes(current) ? String(current) : "1";
    cuotasHint.textContent =
      supported.length && list.length === 1
        ? "Esta tarjeta no tiene cuotas disponibles para este pedido"
        : max > 1
          ? `Hasta ${max} cuotas`
          : "";
    cuotasHint.hidden = !cuotasHint.textContent;
  }

  // Planes de la tarjeta (BIN) para el monto a financiar: filtran las cuotas que no admite
  let installmentsSeq = 0;
  async function refreshInstallments() {
    const t = totals();
    state.installmentsAmount = t.base;
    if (!mp || !state.bin || state.method !== "credito") return;
    const seq = ++installmentsSeq;
    try {
      const res = await mp.getInstallments({
        amount: String(t.base),
        bin: state.bin,
        paymentTypeId: "credit_card",
        locale: "es-AR",
      });
      if (seq !== installmentsSeq) return; // llegó una consulta más nueva
      state.installmentPlans = (res && res[0] && res[0].payer_costs) || [];
      // Solo se ofrecen cuotas que Mercado Pago cobra sin interés al comprador.
      // Si la cuenta no las tiene activadas, ninguna cuota pasa el filtro.
      if (
        state.installmentPlans.length &&
        !state.installmentPlans.some((p) => p.installments > 1 && !p.installment_rate)
      )
        console.warn(
          "[mp] Mercado Pago cobra interés al comprador en las cuotas de esta tarjeta: activá las cuotas sin interés en la cuenta de Mercado Pago",
          state.installmentPlans.map((p) => `${p.installments}x ${p.installment_rate}%`).join(" · "),
        );
    } catch (e) {
      console.error("[mp] getInstallments", e);
      if (seq === installmentsSeq) state.installmentPlans = [];
    }
    setInstallmentOptions();
    renderSummary();
  }

  function initMercadoPago() {
    if (!CARD_ENABLED) return false;
    if (!window.MercadoPago || !ENV.MP_PUBLIC_KEY) {
      console.error(
        "[mp] SDK no cargado o falta MP_PUBLIC_KEY (corré npm run env)",
      );
      mpErrorEl.hidden = false;
      return false;
    }
    try {
      mp = new MercadoPago(ENV.MP_PUBLIC_KEY, { locale: "es-AR" });
      mountSecureFields();
      return true;
    } catch (e) {
      console.error("[mp] init", e);
      mpErrorEl.hidden = false;
      return false;
    }
  }
  const mpReady = initMercadoPago();
  renderNumber();
  renderExpiry();
  renderCvv();

  // ---------- Comprobante de transferencia (después de crear el pedido) ----------
  const receiptInput = document.getElementById("receiptInput");
  const receiptDrop = document.getElementById("receiptDrop");
  const receiptFile = document.getElementById("receiptFile");
  const receiptName = document.getElementById("receiptName");
  const receiptRemove = document.getElementById("receiptRemove");
  const receiptPreview = document.getElementById("receiptPreview");
  const receiptError = document.getElementById("receiptError");
  const receiptSend = document.getElementById("receiptSend");
  const receiptDone = document.getElementById("receiptDone");
  let receiptFileSel = null;
  let placedOrder = null;

  async function setReceipt(file) {
    const problem = file ? await receiptProblem(file) : "";
    receiptFileSel = file && !problem ? file : null;
    receiptError.hidden = !problem;
    receiptError.textContent = problem;
    receiptFile.hidden = !receiptFileSel;
    receiptDrop.hidden = !!receiptFileSel;
    if (receiptFileSel) receiptName.textContent = file.name;
    // Se resetea siempre: elegir el mismo archivo otra vez vuelve a disparar change
    receiptInput.value = "";
    receiptSend.disabled = !receiptFileSel;
  }

  receiptInput.addEventListener("change", () => setReceipt(receiptInput.files[0]));
  receiptRemove.addEventListener("click", () => setReceipt(null));

  // Abre el comprobante elegido en otra pestaña para revisarlo antes de enviarlo
  receiptPreview.addEventListener("click", () => {
    if (!receiptFileSel) return;
    const url = URL.createObjectURL(receiptFileSel);
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });

  ["dragenter", "dragover"].forEach((ev) =>
    receiptDrop.addEventListener(ev, (e) => {
      e.preventDefault();
      receiptDrop.classList.add("is-dragover");
    }),
  );
  ["dragleave", "drop"].forEach((ev) =>
    receiptDrop.addEventListener(ev, (e) => {
      e.preventDefault();
      receiptDrop.classList.remove("is-dragover");
    }),
  );
  receiptDrop.addEventListener("drop", (e) => {
    const file = e.dataTransfer.files[0];
    if (file) setReceipt(file);
  });

  receiptSend.addEventListener("click", async () => {
    if (!receiptFileSel || !placedOrder) return;
    receiptSend.disabled = true;
    receiptSend.textContent = "Enviando…";
    try {
      await uploadReceipt({ userId: user.id, orderId: placedOrder.id, file: receiptFileSel });
      document.querySelector("#transferNext .field").hidden = true;
      receiptDone.hidden = false;
      document.getElementById("orderSuccessNote").hidden = true;
      toast("Comprobante enviado. Te avisamos cuando lo revisemos.", "ok");
    } catch (err) {
      receiptError.hidden = false;
      receiptError.textContent = err.message;
      receiptSend.disabled = false;
    }
    receiptSend.textContent = "Enviar comprobante";
  });

  // Datos de la cuenta, plazo y comprobante una vez creado el pedido
  async function showTransferNext(order) {
    placedOrder = order;
    const seller = await getSellerPrivate(true);
    const bank = seller.bank || {};
    fillBankData(bank, order.total);
    if (!bank.cbu && !bank.alias)
      toast("No pudimos cargar los datos de la cuenta. Los ves en el detalle del pedido o escribinos por WhatsApp.", "bad");
    document.getElementById("transferNext").hidden = false;
  }

  // "Pagar" se deshabilita: transferencia sin comprobante, tarjeta sin SDK de
  // MP o cuando la tarjeta no coincide con la pestaña (crédito/débito)
  // Mientras se procesa el pago se bloquea todo el formulario: inputs, selects,
  // pestañas, comprobante y los campos seguros de MP (no tienen disabled:
  // se tapan con CSS). Al desbloquear se respeta lo que ya estaba deshabilitado.
  let lockedEls = [];
  function setFormLocked(locked) {
    form.classList.toggle("is-processing", locked);
    if (locked) {
      lockedEls = Array.from(
        form.querySelectorAll("input, select, textarea, button"),
      ).filter((el) => el !== payBtn && !el.disabled);
      lockedEls.forEach((el) => (el.disabled = true));
      if (mp && mp.fields && mp.fields.blur) mp.fields.blur();
    } else {
      lockedEls.forEach((el) => (el.disabled = false));
      lockedEls = [];
    }
  }

  function updatePayButton() {
    if (state.processing) return (payBtn.disabled = true);
    if (state.method === "transferencia") payBtn.disabled = false;
    else
      payBtn.disabled =
        !mpReady ||
        !typeWarn.hidden ||
        (!!provinceSelect.value && totals().pending);
  }

  // ---------- Validación de tarjeta ----------
  // La hace el SDK de MP en cada campo (validityChange); acá solo se marca
  // lo que falta y se lleva la vista al primero inválido.
  function validateCard() {
    const missing = ["number", "expiry", "cvv"].filter((k) => !state.fields[k]);
    missing.forEach((k) => secureEls[k].classList.add("is-invalid"));
    if (missing.length) {
      toast("Revisá los datos de la tarjeta", "bad");
      secureEls[missing[0]].scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
      return false;
    }
    if (!state.paymentMethod) {
      toast("No pudimos identificar la tarjeta. Revisá el número.", "bad");
      return false;
    }
    return checkCardType();
  }

  // ---------- Envío del formulario ----------
  function readForm() {
    const f = form.elements;
    return {
      customer: {
        name: `${f.nombre.value.trim()} ${f.apellido.value.trim()}`.trim(),
        email: f.email.value.trim(),
        phone: f.telefono.value.trim(),
        dni: f.dni.value.trim(),
        address: [
          `${f.calle.value.trim()} ${f.numero.value.trim()}`.trim(),
          f.piso.value.trim(),
          f.cp.value.trim(),
          f.ciudad.value.trim(),
          f.provincia.value,
        ]
          .filter(Boolean)
          .join(", "),
      },
      address: {
        calle: f.calle.value.trim(),
        numero: f.numero.value.trim(),
        piso: f.piso.value.trim(),
        cp: f.cp.value.trim(),
        ciudad: f.ciudad.value.trim(),
        provincia: f.provincia.value,
      },
    };
  }

  // Guarda teléfono y dirección en el perfil para la próxima compra (sin
  // perder lo que el perfil tenía y el checkout no pide, como el país)
  function saveProfile({ customer, address }) {
    const prev = (profile && profile.address) || {};
    sb.from("profiles")
      .update({
        phone: customer.phone,
        address: { ...prev, dni: customer.dni, ...address },
      })
      .eq("id", user.id)
      .then(() => {});
  }

  // Pago aprobado: el círculo se dibuja, después el tilde, pulso y sonido.
  // Resuelve cuando termina (~1.8 s) y recién ahí se muestra el pedido.
  const approvedEl = document.getElementById("payApproved");
  function playApproval() {
    return new Promise((resolve) => {
      checkout.hidden = true;
      approvedEl.hidden = false;
      approvedEl.classList.remove("is-play");
      void approvedEl.offsetWidth;
      approvedEl.classList.add("is-play");
      window.scrollTo({ top: 0, behavior: "smooth" });
      setTimeout(approvalSound, 1150); // junto con el pulso
      setTimeout(() => {
        approvedEl.hidden = true;
        approvedEl.classList.remove("is-play");
        resolve();
      }, 2100);
    });
  }

  // Dos notas cortas (sin archivos de audio): se genera con Web Audio
  function approvalSound() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const master = ctx.createGain();
      master.gain.value = 0.18;
      master.connect(ctx.destination);
      [
        [659.25, 0],
        [987.77, 0.13],
      ].forEach(([freq, at]) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        const t0 = ctx.currentTime + at;
        gain.gain.setValueAtTime(0, t0);
        gain.gain.linearRampToValueAtTime(1, t0 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.45);
        osc.connect(gain).connect(master);
        osc.start(t0);
        osc.stop(t0 + 0.5);
      });
      setTimeout(() => ctx.close(), 1200);
    } catch (e) {
      /* sin audio: la animación alcanza */
    }
  }

  function showSuccess(order, { methodLabel, note, title }) {
    if (title) document.getElementById("orderSuccessTitle").textContent = title;
    document.getElementById("orderNumber").textContent = "CS-" + order.number;
    // (transferencia y pago pendiente reemplazan el texto y estos spans ya no están)
    const methodEl = document.getElementById("orderMethod");
    const totalEl = document.getElementById("orderTotal");
    if (methodEl) methodEl.textContent = methodLabel;
    if (totalEl) totalEl.textContent = formatPrice(order.total);
    document.getElementById("orderDetailLink").href =
      "/compra-detalle.html?id=" + order.id;
    const noteEl = document.getElementById("orderSuccessNote");
    noteEl.hidden = !note;
    noteEl.textContent = note || "";

    state.completed = true;
    store.clear();
    countEl.textContent = "";
    checkout.hidden = true;
    success.hidden = false;
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // Clave del intento de compra: si se corta la conexión y se reintenta, el
  // servidor devuelve el mismo pedido en lugar de crear otro. Se renueva
  // cuando el servidor respondió (el intento terminó, bien o mal).
  const newKey = () =>
    crypto.randomUUID
      ? crypto.randomUUID()
      : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
          (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16),
        );
  let clientKey = newKey();

  // POST a /api/* con la sesión de Supabase -> {res, out}
  async function postApi(path, body) {
    const { data: sess } = await sb.auth.getSession();
    if (!sess || !sess.session)
      throw new Error("Tu sesión venció. Volvé a ingresar.");
    let res;
    try {
      res = await fetch(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + sess.session.access_token,
        },
        body: JSON.stringify({ ...body, client_key: clientKey }),
      });
    } catch (e) {
      // Sin respuesta: se conserva la clave para que el reintento no duplique
      throw new Error(
        "No pudimos conectarnos. Revisá tu conexión y volvé a intentar: si el pedido llegó a crearse, no se va a duplicar.",
      );
    }
    clientKey = newKey();
    let out = {};
    try {
      out = await res.json();
    } catch (e) {
      out = {};
    }
    return { res, out };
  }

  const cartItems = () =>
    store.getItems().map((it) => ({ product_id: it.id, qty: it.qty }));

  // El precio o el envío cambiaron desde que se cargó la página: se actualiza
  // el carrito y se le muestra el total nuevo antes de crear el pedido
  async function onTotalChanged(out) {
    const rows = (await refreshCart()).map(toCard);
    cartRows.splice(0, cartRows.length, ...rows);
    state.cardKey = ""; // el recargo también puede haber cambiado
    render();
    throw new Error(out.error || "El total cambió. Revisá el resumen y confirmá de nuevo.");
  }

  // Transferencia: el pedido se crea en el backend (calcula el envío y reserva
  // el stock). El comprobante se sube después, en la confirmación.
  async function payWithTransfer(data) {
    const { res, out } = await postApi("/api/orders/transfer", {
      items: cartItems(),
      customer: data.customer,
      address: data.address,
      expected_total: totals().total,
    });
    if (res.status === 409 && out.code === "total_changed") await onTotalChanged(out);
    if (!res.ok || !out.order)
      throw new Error(out.error || "No pudimos crear el pedido. Probá de nuevo en unos minutos.");
    const order = out.order;

    saveProfile(data);
    return async () => {
      const deadline = new Date(Date.now() + 48 * 3600 * 1000).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
      document.getElementById("orderSuccessText").innerHTML =
        `Reservamos tu pedido por <strong>$${formatPrice(order.total)}</strong>. Transferí ese monto a la cuenta de abajo y subí el comprobante <strong>antes del ${escapeHtml(deadline)} hs</strong>: si no lo recibimos, el pedido se cancela y el stock se libera.`;
      showSuccess(order, {
        methodLabel: "transferencia",
        title: "¡Pedido reservado!",
        note: "Si ahora no podés, subí el comprobante más tarde desde el detalle del pedido (Mi cuenta > Mis compras).",
      });
      await showTransferNext(order);
      askPush(800);
    };
  }

  // Tarjeta: token con el SDK de MP -> /api/mp/pay (orden + cobro en el servidor)
  async function payWithCard(data) {
    const dni = data.customer.dni.replace(/\D/g, "");
    let token;
    try {
      token = await mp.fields.createCardToken({
        cardholderName: inName.value.trim(),
        identificationType: "DNI",
        identificationNumber: dni,
      });
    } catch (e) {
      console.error("[mp] createCardToken", e);
      const msg = Array.isArray(e)
        ? e.map((x) => x.message).join(". ")
        : e && e.message;
      throw new Error(
        msg && /card|security|expir|number/i.test(msg)
          ? "Revisá los datos de la tarjeta."
          : "No pudimos validar la tarjeta. Revisá los datos e intentá de nuevo.",
      );
    }
    if (!token || !token.id)
      throw new Error("No pudimos validar la tarjeta. Intentá de nuevo.");

    const pm = state.paymentMethod;
    const { res, out } = await postApi("/api/mp/pay", {
      expected_total: totals().total,
      method: state.method,
      items: cartItems(),
      customer: data.customer,
      address: data.address,
      installments: selectedInstallments(),
      card: {
        token: token.id,
        payment_method_id: pm.id,
        payment_type_id: pm.payment_type_id,
        bin: state.bin, // el backend verifica que MP no le sume interés en cuotas
        brand: pm.name,
        last_four: token.last_four_digits || "",
      },
    });
    if (res.status === 409 && out.code === "total_changed") await onTotalChanged(out);
    if (!res.ok) {
      const err = new Error(out.error || "No pudimos procesar el pago");
      err.rejected = res.status === 402;
      throw err;
    }

    saveProfile(data);
    const card = out.payment || {};
    const label = `${PAYMENT[state.method].label.toLowerCase()}${card.brand ? ` ${card.brand}` : ""}${card.last_four ? ` •••• ${card.last_four}` : ""}${card.installments > 1 ? ` en ${card.installments} cuotas` : ""}`;
    if (out.result === "pending") {
      return () => {
        document.getElementById("orderSuccessText").innerHTML =
          `Mercado Pago está procesando tu pago con <strong>${escapeHtml(label)}</strong> por <strong>$${formatPrice(out.order.total)}</strong>.`;
        showSuccess(out.order, {
          methodLabel: label,
          note: "El pedido queda pendiente hasta que se acredite. Te avisamos por acá y por notificación cuando esté confirmado.",
        });
      };
    }
    return async () => {
      await playApproval();
      showSuccess(out.order, { methodLabel: label });
    };
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    // Otro envío en curso (Enter repetido, requestSubmit, otra vía): se ignora
    if (state.processing || state.completed) return;
    form.classList.add("is-submitted");
    if (!form.checkValidity()) {
      form.reportValidity();
      return;
    }
    if (PAYMENT[state.method].card && (!mpReady || !validateCard())) return;

    const data = readForm();
    // El botón queda bloqueado (mínimo 3 s) hasta que el pago termine, y
    // recién después se muestra la confirmación
    state.processing = true;
    const prevLabel = payBtn.textContent;
    payBtn.textContent = "Procesando pago…";
    updatePayButton();
    setFormLocked(true);
    const minWait = new Promise((r) =>
      setTimeout(r, state.method === "transferencia" ? 800 : 3000),
    );
    try {
      const [finish] = await Promise.all([
        state.method === "transferencia"
          ? payWithTransfer(data)
          : payWithCard(data),
        minWait,
      ]);
      await finish();
    } catch (err) {
      console.error(err);
      await minWait;
      // Nunca un error técnico en inglés ("Failed to fetch", errores de la base)
      const msg = err && err.message && /[áéíóúñ¿¡]|^(Tu |No |El |La |Un |Ya |Hiciste |Sin |Podés |Revis|Ingres|Complet|Eleg)/.test(err.message)
        ? err.message
        : "No pudimos procesar el pedido. Probá de nuevo en unos minutos.";
      toast(msg, "bad");
      // Si se llegó a crear (y cancelar) la orden, la compra vuelve a quedar pendiente
      syncDraft();
      state.processing = false;
      setFormLocked(false);
      payBtn.textContent = prevLabel;
      updatePayButton();
    }
  });

  // ---------- Estado general ----------
  function render() {
    if (state.completed) return;
    const items = store.getItems();
    const qty = store.totalQty();

    countEl.textContent =
      qty === 0 ? "" : `${qty} ${qty === 1 ? "producto" : "productos"}`;
    checkout.hidden = items.length === 0;
    empty.hidden = items.length !== 0;
    if (items.length) {
      renderTabs();
      renderSummary();
    }
  }

  store.onChange(render);

  // Compra en curso guardada en la cuenta: si se va sin pagar (aunque borre los
  // datos del navegador) al volver se recupera el carrito y se le avisa.
  // Al crearse el pedido la base la borra sola (migración 0029).
  function syncDraft() {
    if (!state.completed && store.totalQty() > 0)
      saveCheckoutDraft(store.getItems());
  }
  let draftTimer = null;
  store.onChange(() => {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(syncDraft, 800);
  });
  // Cambió de pestaña o cerró: la última vez que estuvo en el pago es ahora
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") syncDraft();
  });
  syncDraft();

  // Estado inicial: transferencia (activa panel y deshabilita los campos del resto)
  state.method = "";
  setMethod(CARD_ENABLED ? "credito" : "transferencia");
  render();
});
