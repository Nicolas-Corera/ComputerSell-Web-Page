// Envío propio: código, link de seguimiento y distancias (lo que comparten la
// tienda y el panel), y el mapa solo donde la CSP y los permisos lo dejan.
// Uso: node --test tests/js/
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const ROOT = path.join(__dirname, "..", "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const load = () => import(pathToFileURL(path.join(ROOT, "assets/js/core/private-tracking.js")).href);

test("código propio y número de pedido", async () => {
  const { isPrivateCode, parseOrderNumber, trackingPath } = await load();
  assert.ok(isPrivateCode(" cse-7k3m9q2x "));
  assert.ok(!isPrivateCode("AB123456789AR"), "el del correo no es propio");
  assert.ok(!isPrivateCode("CSE-0O1ILAAA"), "sin caracteres confusos");
  assert.strictEqual(parseOrderNumber("CS-120"), 120);
  assert.strictEqual(parseOrderNumber("120"), 120);
  assert.strictEqual(parseOrderNumber("120; drop"), null);
  assert.strictEqual(trackingPath(120, "CSE-7K3M9Q2X"), "/seguimiento?pedido=120&codigo=CSE-7K3M9Q2X");
});

test("antigüedad y distancia", async () => {
  const { ageLabel, distanceMeters } = await load();
  assert.strictEqual(ageLabel(5), "hace 5 s");
  assert.strictEqual(ageLabel(125), "hace 2 min");
  const d = distanceMeters({ lat: -34.6037, lng: -58.3816 }, { lat: -34.6047, lng: -58.3816 });
  assert.ok(d > 100 && d < 125, "0,001° de latitud son unos 111 m: " + d);
});

test("la ubicación solo se habilita en el panel; el mapa está permitido en la CSP", () => {
  const cfg = JSON.parse(read("vercel.json"));
  const withGeo = cfg.headers.filter((r) => r.headers.some((h) => h.key === "Permissions-Policy" && !h.value.includes("geolocation=()")));
  assert.strictEqual(withGeo.length, 1);
  assert.deepStrictEqual(withGeo[0].has, [{ type: "host", value: "dash\\..*" }]);
  assert.strictEqual(cfg.headers[cfg.headers.length - 1], withGeo[0], "va última para pisar la general");
  const csp = cfg.headers.find((r) => r.source === "/(.+)").headers.find((h) => h.key === "Content-Security-Policy").value;
  assert.match(csp, /img-src [^;]*https:\/\/tile\.openstreetmap\.org/);
});

test("Leaflet va con versión exacta e integridad, y la página no se indexa", () => {
  const html = read("tienda/seguimiento.html");
  assert.match(html, /leaflet@1\.9\.4\/dist\/leaflet\.js" integrity="sha384-/);
  assert.match(html, /<meta name="robots" content="noindex/);
});
