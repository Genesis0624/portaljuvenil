/* =========================================================
   Portal Juvenil — Configuración
   ---------------------------------------------------------
   AQUÍ se cambia el nombre del proyecto del año. Cuando la
   sociedad vote el nombre 2027 (Imparable 2.0, Redimidos,
   Inquebrantables, Renacidos...), cambia solo MARCA abajo.
   Lo único que queda fuera de este archivo es manifest.json
   (el nombre del ícono al instalar la app en el celular).

   Modo de datos (se detecta solo):
   - En local (localhost / archivo) -> modo DEMO (datos de
     prueba en el navegador, no tocan la base real).
   - Desplegado (Vercel) -> usa la mini-API "/api/imparable"
     que habla con tu base de datos Neon.
   Si alguna vez quieres forzar un modo, cambia API_URL a mano:
     ""               -> demo
     "/api/imparable" -> backend Neon
   Ver DEPLOY.md.
   ========================================================= */
(function () {
  var h = (location.hostname || '').toLowerCase();
  var esLocal = h === 'localhost' || h === '127.0.0.1' || h === '' || location.protocol === 'file:';
  window.IMPARABLE_CONFIG = {
    API_URL: esLocal ? '' : '/api/imparable',

    // Zona horaria de la sociedad (República Dominicana).
    ZONA_HORARIA: 'America/Santo_Domingo',

    MARCA: {
      nombre: 'IMPARABLE',   // como se ve en títulos y logo
      destacar: 3            // posición de la letra dorada del logo (0 = primera; -1 = ninguna)
    }
  };

  /* ---------- Aplica la marca en la página ---------- */
  function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function aplicarMarca() {
    var m = window.IMPARABLE_CONFIG.MARCA, n = m.nombre, i = m.destacar;
    var logo = (i >= 0 && i < n.length) ? esc(n.slice(0, i)) + '<span>' + esc(n.charAt(i)) + '</span>' + esc(n.slice(i + 1)) : esc(n);
    document.title = document.title.replace(/IMPARABLE/g, n);
    document.querySelectorAll('[data-marca]').forEach(function (el) { el.innerHTML = logo; });
    document.querySelectorAll('[data-marca-texto]').forEach(function (el) { el.textContent = n; });
  }
  window.IMPARABLE_CONFIG.aplicarMarca = aplicarMarca;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', aplicarMarca);
  else aplicarMarca();
})();
