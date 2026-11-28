# Desplegar IMPARABLE con Neon + Vercel

Esta guía conecta la app a una base de datos real **Neon** (PostgreSQL), alojando
todo en **Vercel** (la app y una mini‑API que habla con Neon). El despliegue se hace
desde **GitHub**. Tú ya tienes las tres cuentas.

Arquitectura:
```
Navegador (la app)  ──>  /api/imparable (función en Vercel)  ──>  Neon (base de datos)
```
La contraseña de la base **nunca** llega al navegador: vive como variable de entorno
en Vercel.

---

## Paso 1 — Crear la base de datos en Neon
1. Entra a https://neon.tech y abre (o crea) un proyecto.
2. En el panel del proyecto, busca **Connection string** (cadena de conexión).
   Cópiala. Se ve así:
   `postgresql://usuario:clave@ep-xxxx.neon.tech/neondb?sslmode=require`
   Guárdala, la necesitarás en el Paso 4.
3. Abre el **SQL Editor** de Neon, pega TODO el contenido de **`schema.sql`** y
   ejecútalo. Esto crea las tablas y carga los datos demo (6 equipos, el reto y el
   PIN de administrador de fábrica `2468`). La primera vez que entres como
   directiva con `2468`, la app te obligará a elegir un PIN nuevo de 6 a 8 dígitos.

---

## Paso 2 — Subir el proyecto a GitHub
Yo te puedo dejar el repositorio listo (git init + commit). Solo necesito que crees
un repositorio vacío en tu GitHub (o me confirmes su URL) y lo conectamos. Si
prefieres hacerlo tú: sube esta carpeta completa a un repo nuevo de GitHub.

> Importante: el archivo `.gitignore` ya evita subir `node_modules`. No subas la
> cadena de conexión de Neon a GitHub: irá como variable de entorno en Vercel.

---

## Paso 3 — Importar en Vercel
1. Entra a https://vercel.com → **Add New… → Project**.
2. **Import** el repositorio de GitHub de la app.
3. Framework Preset: **Other** (no requiere comando de build). Deja lo demás por
   defecto.
4. Aún **no** pulses Deploy; primero agrega la variable de entorno (Paso 4).

---

## Paso 4 — Conectar Neon (variable de entorno)
1. En la pantalla de importación (o luego en **Settings → Environment Variables**),
   agrega:
   - **Name:** `DATABASE_URL`
   - **Value:** la *connection string* de Neon del Paso 1.
   - Marca los tres entornos (Production, Preview, Development).
2. Agrega también **`PIN_SECRET`**: una frase larga y aleatoria que solo tú conozcas
   (por ejemplo 30+ letras y números). Sirve para guardar los PINs **cifrados** en
   Neon. **No la cambies después**: si cambia, todos los PINs dejan de funcionar y
   habría que volver a asignarlos. Si no la pones, la app funciona igual pero los
   PINs quedan guardados sin cifrar.
3. (Opcional) **`ZONA_HORARIA`**: por defecto `America/Santo_Domingo`.
4. Ahora sí: **Deploy**.

> Alternativa de un clic: en Vercel, pestaña **Storage → Connect / Create →
> Postgres (Neon)** crea/enlaza la base y agrega `DATABASE_URL` automáticamente.
> Si usas esa, igual debes correr `schema.sql` en el SQL Editor de esa base.

---

## Paso 5 — Activar el modo backend en la app
1. Abre **`config.js`** y pon:
   ```js
   window.IMPARABLE_CONFIG = { API_URL: "/api/imparable" };
   ```
2. Sube el cambio (commit) → Vercel redepliega solo.
   *(Mientras `API_URL` esté vacío, la app sigue en modo demo.)*

---

## Paso 6 — Probar juntos
Cuando esté desplegado, lo probamos de punta a punta contra tu base real:
crear equipo, registrar, validar criterio por criterio, publicar, ver ranking,
historial y feedback. Tu URL pública de Vercel (la del ranking) es la que pones en
el **código QR**.

---

## Notas
- **Cambios en el código:** cada vez que hagas commit a GitHub, Vercel redepliega
  automáticamente. No hay que “re‑publicar” a mano.
- **Zona horaria:** fechas, horas y cortes del ranking (semana de domingo a sábado,
  mes) se calculan en hora de República Dominicana (`America/Santo_Domingo`).
  Se cambia con `ZONA_HORARIA` en Vercel y `ZONA_HORARIA` en `config.js`.
- **Nombre del proyecto (marca):** se cambia en **un solo lugar**, `config.js` →
  `MARCA.nombre` (y `destacar`, la letra dorada del logo). Aparte, cambia el
  nombre del ícono en `manifest.json`.
- **PIN de administrador:** se cambia desde la app: Directiva → Equipos →
  *Cambiar PIN de directiva* (6 a 8 dígitos).
- **Respaldo:** Neon guarda historial/branches de la base; puedes exportar cuando
  quieras.
- **Seguridad:**
  - El servidor comprueba el PIN y el rol en **cada** acción que escribe
    (directiva, secretario, líder). La pantalla de PIN ya no es la única barrera.
  - Con `PIN_SECRET`, los PINs se guardan cifrados. Los PINs viejos en texto
    plano se cifran solos la próxima vez que alguien entra con ellos.
  - Tras **10 PINs equivocados seguidos** desde la misma red, esa red queda
    bloqueada 15 minutos. Ojo: en el Wi‑Fi de la iglesia todos comparten red.
  - Los equipos creados desde la pantalla del secretario quedan **inactivos**
    hasta que la directiva los active (Directiva → Equipos → Editar).
  - Comparte el acceso de directiva/secretario solo con quien corresponda.

---

## Migración — perfil de Líder (septiembre 2026)
Antes de subir este cambio a GitHub, ejecuta esto **una vez** en el SQL Editor de Neon
(si no, el servidor fallará al leer los equipos):

```sql
ALTER TABLE equipos   ADD COLUMN IF NOT EXISTS pin_lider    TEXT;
ALTER TABLE equipos   ADD COLUMN IF NOT EXISTS lider_nombre TEXT;
ALTER TABLE registros ADD COLUMN IF NOT EXISTS detalle      JSONB DEFAULT '{}'::jsonb;
```

Después, la directiva asigna nombre y código de cada líder en **Directiva › Equipos › Editar**.
