# Salud Vital · Plataforma clínica

Aplicación web funcional construida a partir del prototipo navegable
*"Salud Vital – Prototipo de plataforma clínica"* y de su especificación
[`../SALUD_VITAL_SPEC.md`](../SALUD_VITAL_SPEC.md).

Tres entradas independientes sobre un **expediente clínico aislado por
especialidad**:

| Entrada | Ruta | Usuarios |
|---|---|---|
| App del paciente | `/app` | Pacientes (móvil primero, instalable como PWA) |
| Portal profesional | `/pro` | Fisioterapeutas, nutriólogos, psicólogos, médicos |
| Panel administrativo | `/admin` | Dirección, recepción, marketing, farmacia, laboratorio |

Toda la interfaz está en español de México, la moneda es MXN y la zona horaria
es configurable (`America/Mexico_City` por defecto).

---

## Arranque rápido

Requisitos: **Node.js 20 o superior**. No hace falta Docker ni base de datos
externa.

```bash
npm install
npx prisma migrate dev     # crea dev.db y aplica las migraciones
npm run seed               # carga el escenario de demostración
npm run dev                # http://localhost:3000
```

### Cuentas de demostración

Todas usan la contraseña **`SaludVital2026`**. En desarrollo, la pantalla de
inicio de sesión incluye un desplegable que las llena por ti.

| Rol | Correo |
|---|---|
| Paciente (Mariana López Herrera, PAC-00482) | `mariana@example.com` |
| Fisioterapeuta (Lic. Andrés Rivas) | `andres.rivas@saludvital.mx` |
| Nutrióloga (Lic. Paula Medina) | `paula.medina@saludvital.mx` |
| Psicóloga (Mtra. Laura Castillo) | `laura.castillo@saludvital.mx` |
| Médico (Dr. Jorge Salinas) | `jorge.salinas@saludvital.mx` |
| Ortopedista (Dr. Ricardo Paz) | `ricardo.paz@saludvital.mx` |
| Recepción (Daniela Ortiz) | `recepcion@saludvital.mx` |
| Dirección (Beatriz Campos) | `direccion@saludvital.mx` |
| Marketing (Hugo Benítez) | `marketing@saludvital.mx` |
| Farmacia (Rosa Villalobos) | `farmacia@saludvital.mx` |
| Laboratorio (Víctor Juárez) | `laboratorio@saludvital.mx` |
| Superadministración (único acceso a Usuarios y catálogos) | `admin@saludvital.mx` |

> Todos los nombres y cifras son ficticios y existen solo como datos de
> demostración.

### Comandos

| Comando | Qué hace |
|---|---|
| `npm run dev` | Servidor de desarrollo |
| `npm run build` / `npm start` | Compilación y arranque de producción (migra y siembra si hace falta) |
| `npm run seed` | Recarga el escenario de demostración (borra y vuelve a crear) |
| `npm run db:migrate` | Crea y aplica una migración |
| `npm run db:reset` | Reinicia la base de datos y vuelve a sembrar |
| `npm run db:studio` | Prisma Studio |
| `npm test` | 66 pruebas unitarias y de integración (Vitest) |
| `npm run e2e` | 106 pruebas de extremo a extremo (Playwright) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | ESLint |

Además, `node scripts/captura.mjs <correo> <ruta>…` guarda capturas de
pantalla en `capturas/` contra el servidor de desarrollo, para revisar a ojo
una pantalla sin recorrerla a mano. Admite `"/ruta>Texto del enlace#Pestaña"`.

---

## Stack

- **Next.js 16** (App Router) + **React 19** + TypeScript estricto
- **Tailwind CSS v4** con los tokens del prototipo en `src/app/globals.css`
- **Prisma 7 + SQLite** (adaptador `better-sqlite3`)
- Autenticación propia con sesiones en base de datos y **argon2**
- **Zod** en todos los formularios y endpoints
- **SSE** sobre un bus de eventos en proceso para el tiempo real
- **@react-pdf/renderer** para recetas, indicaciones, resultados y comprobantes
- **qrcode** para generar y **html5-qrcode** para leer el QR de llegada
- Gráficas SVG propias, sin dependencias
- **Vitest** y **Playwright** para pruebas

Las decisiones de stack que se desvían de la spec (PostgreSQL, Auth.js,
`pg-boss`, MinIO) están justificadas con su ruta de salida en
[`DECISIONES.md`](DECISIONES.md).

---

## Cómo está organizado

```
prisma/
  schema.prisma          modelo de datos (spec §5)
  seed.ts                escenario de demostración (spec §15)
src/
  app/
    (auth)/              login, registro, recuperar
    (app)/app/           app del paciente
    (pro)/pro/           portal profesional
    (admin)/admin/       panel administrativo
    api/
      events/            canal SSE por usuario
      archivos/          descarga con URL firmada
      documentos/        PDFs generados al vuelo
      lab/results/       publicación de resultados por API
  components/
    ui/                  librería del sistema de diseño (spec §3.4)
    app/ pro/ admin/     componentes por entrada
  lib/
    enums.ts             enumerados y etiquetas en español
    permissions.ts       can(user, action, resource) — puro y probado
    access.ts            resolución de permisos contra la base de datos
    scheduling.ts        disponibilidad y máquina de estados
    policies.ts          cancelación, vigencias, costos
    auth.ts crypto.ts audit.ts events.ts notify.ts payments.ts storage.ts format.ts
  server/
    actions/             server actions por dominio
    queries/             cargadores de datos por pantalla
    pdf/                 documentos PDF
    jobs.ts              tareas programadas
tests/
  unit/            can(), disponibilidad, políticas, máquinas de estado
  integration/     doble reserva bajo concurrencia
  e2e/             los flujos de aceptación de la spec §17
```

### Pruebas

```bash
npm test          # Vitest
npm run e2e       # Playwright (crea y siembra e2e.db aparte)
```

Las pruebas de extremo a extremo levantan su propio servidor en el puerto 3100
con una base de datos desechable, así que **no tocan tus datos de desarrollo**.
Next no permite dos servidores de desarrollo sobre la misma carpeta: detén
`npm run dev` antes de correrlas.

### Modelo de permisos

La autorización vive en `src/lib/permissions.ts` como una **función pura**
`can(actor, action, resource)`, con los hechos ya resueltos. `src/lib/access.ts`
es quien consulta la base de datos y la invoca. Se aplica en *server actions* y
rutas de API, **nunca solo en el cliente**.

Las cuatro reglas que no se negocian (spec §4.2):

1. Un profesional solo tiene acceso completo al expediente de **su**
   especialidad, y solo de pacientes con los que tiene relación de atención.
2. El acceso a otra área requiere una **referencia interna vigente autorizada
   por el paciente**, es de solo lectura y se limita a los elementos elegidos.
3. **Las notas de Psicología nunca se comparten**, bajo ninguna circunstancia.
4. Los roles administrativos **nunca** ven contenido clínico.

Cada lectura de información compartida deja un registro en `AccessLog`.

---

## Integraciones

Todas están detrás de un adaptador con implementación simulada por defecto, de
modo que el proyecto arranca sin cuentas de terceros.

| Integración | Por defecto | Cómo activar la real |
|---|---|---|
| Pagos | `MockPaymentProvider` | `PAYMENT_PROVIDER=stripe` + llaves ([abajo](#cobrar-de-verdad-con-stripe)) |
| Correo | Consola | `MAIL_DRIVER=smtp` + `SMTP_URL` |
| WhatsApp | Simulado en consola | Implementar `WhatsAppAdapter` |
| Web push | Solo registra | `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` |
| Archivos | Disco local (`./storage`) | Implementar `StorageAdapter` con S3 |

**Prueba de pago rechazado:** elige la tarjeta terminada en **0002**, tanto en
el paso 3 de Agendar como al confirmar un pedido de farmacia. Son los cuatro
dígitos de la tarjeta que Stripe rechaza en modo prueba
(`4000 0000 0000 0002`), así que la misma prueba sirve con las dos pasarelas.

### Cobrar de verdad con Stripe

Hacen falta tres llaves, todas del panel de Stripe:

| Variable | Dónde sale | Quién la ve |
|---|---|---|
| `STRIPE_SECRET_KEY` | Claves de API → clave secreta | **Solo el servidor** |
| `STRIPE_PUBLISHABLE_KEY` | Claves de API → clave publicable | El navegador de cada paciente |
| `STRIPE_WEBHOOK_SECRET` | Webhooks → el destino que des de alta | Solo el servidor |

El webhook apunta a `POST https://<dominio>/api/pagos/stripe` y escucha
`payment_intent.succeeded`, `payment_intent.payment_failed` y
`charge.refunded`.

Con las llaves puestas, antes de probar desde la app:

```bash
npm run stripe:check
```

Pide una autorización de $1 MXN con la tarjeta de prueba de Stripe y la suelta
enseguida, así que no cobra nada. Comprueba de paso que la llave publicable
sea de la misma cuenta y del mismo modo que la secreta, que es el error que
más cuesta ver: todo compila, la pantalla carga y el cobro falla sin motivo
aparente. Con una llave `sk_live_` se niega a correr.

Si pones `PAYMENT_PROVIDER=stripe` sin `STRIPE_SECRET_KEY`, el arranque avisa
por consola y se queda con el mock. Es deliberado: un cobro simulado se nota
enseguida —no aparece en Stripe—, mientras que una app que no levanta deja sin
agenda a toda la clínica.

**El número de tarjeta no pasa por este servidor.** Con Stripe activo, el alta
de tarjeta se hace en un formulario que sirve Stripe dentro de un marco
aparte, y lo que vuelve es una referencia (`pm_…`). El formulario manual de
`addPaymentMethod` solo funciona con el mock; con Stripe se rechaza.

**El cobro va en dos tiempos.** Primero se *autoriza* —el banco aparta el
dinero, y es donde puede pedir 3-D Secure, que solo resuelve el navegador del
paciente— y solo cuando la cita o el pedido quedan creados se *cobra*. Si el
paciente abandona a medias, la autorización caduca sola y nunca llega a verse
un cargo.

**Las cantidades.** El sistema cuenta en pesos enteros y Stripe en centavos.
La conversión vive en `aCentavos` / `aPesos`, en un solo sitio: mal puesta,
cobra cien veces de más o de menos sin que nada falle.

### Publicar resultados de laboratorio por API

```bash
curl -X POST http://localhost:3000/api/lab/results \
  -H "x-api-key: $LAB_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "patientFolio": "PAC-00482",
    "studyName": "Perfil tiroideo",
    "values": [
      { "analyte": "TSH", "value": "2.1", "unit": "µUI/mL", "refRange": "0.4 – 4.0" }
    ]
  }'
```

Si se omite `flag`, se deduce del rango de referencia. Al publicarse, el
paciente recibe la notificación y el estudio aparece como **NUEVO** en su app.

### Adjuntar el informe del laboratorio

En `/admin/laboratorio`, cada estudio tiene **Archivos del estudio**: ahí se
sube el informe que entrega el laboratorio (PDF, JPG, PNG o WebP, hasta 15 MB
y 12 archivos por estudio). Es independiente del PDF que Salud Vital genera a
partir de los valores capturados; el paciente ve los dos.

Dos reglas que conviene tener presentes:

- Un archivo llega al paciente **solo si el estudio está en «Listo» y además
  está marcado como visible**. Por eso se puede adjuntar el informe durante
  «En análisis» o «Validación» sin que se filtre un borrador sin firmar: la
  etiqueta del archivo dice «Visible al publicar» hasta que alguien valide.
- Si el informe llega *después* de publicar, al adjuntarlo se avisa al
  paciente.

La casilla **Visible para el paciente** se puede apagar para dejar un archivo
solo a la vista del laboratorio. Dirección entra a la pantalla de lectura y ve
que el archivo existe, pero no puede abrirlo: su contenido es clínico
(spec §4.2, regla 7).

Las descargas pasan por `/api/documentos?tipo=laboratorio-archivo&id=…`, que
vuelve a comprobar permisos en cada petición; el archivo en sí vive fuera de
`public/` y nunca tiene URL pública.

---

## Dar de alta un paciente

Hasta ahora un expediente solo nacía si el propio paciente se registraba en
`/registro`. También se abre desde dentro, con el botón **Nuevo paciente**:

- **Recepción**, en `/admin/recepcion`.
- **Cualquier profesional**, en `/pro/pacientes`, sea cual sea su especialidad.

Abrir el expediente son datos de filiación, no contenido clínico, así que esto
no contradice la regla 7 del §4.2: recepción sigue sin poder leer una nota.
Dirección no da de alta —su papel en el panel es de lectura— y el resto de
roles de mostrador tampoco.

El formulario pide nombre, fecha de nacimiento y sexo, y **exige marcar que el
paciente aceptó el aviso de privacidad**: sin consentimiento expreso no se abre
nada (LFPDPPP, spec §13). Queda guardado en `Consent`, igual que en el
auto-registro. Mientras se escribe el nombre se avisa de expedientes parecidos;
es un aviso y no un bloqueo, porque quien tiene al paciente delante es quien
sabe si se trata de la misma persona.

### El correo es opcional

En mostrador llega gente sin correo a la mano. Obligarlo no consigue que lo
traigan: consigue que alguien escriba `no@tiene.com` para poder seguir.

- **Con correo** se crea la cuenta y se genera una contraseña temporal
  (`Vital-K7M3PQ`) que aparece **una sola vez** en pantalla para dictársela, y
  que además se le envía por correo.
- **Sin correo** el expediente se abre igual y funciona, pero la cuenta nace
  apagada: nadie —tampoco quien la dio de alta— conoce una contraseña suya.
  Internamente se guarda una dirección derivada del folio en el dominio
  reservado `sin-correo.saludvital.local`, que jamás resuelve; ninguna pantalla
  la muestra.

El correo se puede capturar en tres momentos, porque en los tres aparece:

- **Al instante**, en el propio resumen del alta: «Capturar correo ahora».
- **Después**, desde la lista de expedientes del profesional, en la fila del
  paciente («Dar acceso a la app»).
- **En mostrador**, en Recepción, bajo **Expedientes sin acceso a la app**.

Lo puede hacer recepción sobre cualquier expediente, y **quien abrió el
expediente** sobre el suyo. Es el permiso `patient:grant-access`, distinto de
`patient:write`: terminar un alta que quedó a medias no es lo mismo que
mantener después los datos de filiación, que sigue siendo solo de recepción. Si
solo pudiera recepción, el profesional que da de alta a alguien sin correo se
quedaría sin salida, porque no puede entrar al panel administrativo.

### Relación de atención

El profesional que da de alta a un paciente obtiene relación de atención con él,
igual que si tuviera una cita. Es una extensión deliberada de la regla 2 del
§4.2, que no preveía el alta en mostrador: sin ella, el médico crearía el
expediente y acto seguido se toparía con «no tienes una relación de atención con
este paciente». No ensancha nada más —sigue siendo solo su especialidad, y
Psicología sigue sin compartirse jamás— y queda registrado en
`Patient.registeredById` y en la bitácora.

Los folios (`PAC-00512`) se asignan a partir del más alto que exista, no del
total de pacientes: así dar de baja un expediente no hace que el siguiente alta
reclame un folio ya emitido.

---

## Dar de alta a un profesional son dos pasos

En **Usuarios y catálogos** primero se crea el usuario con el rol
*Profesional*, en la pestaña **Usuarios**, y después su ficha —especialidad,
cédula y agenda semanal— en **Profesionales**. Tiene que ser en ese orden,
porque la ficha se cuelga de una cuenta que ya exista.

Entre un paso y el otro la cuenta existe y puede iniciar sesión, pero el
portal profesional todavía no la deja entrar: sin ficha no hay especialidad
con la que abrir un expediente. Quien entre así cae en **`/sin-acceso`**, una
pantalla que dice qué falta y ofrece cerrar sesión; en cuanto se guarda la
ficha, esa misma pantalla lo manda a su portal.

Es la única pantalla del sistema que no redirige a ningún lado teniendo
sesión, y existe porque el resto sí lo hace: antes, un profesional sin ficha
rebotaba entre `/` y `/pro` hasta que el navegador cortaba con
`ERR_TOO_MANY_REDIRECTS`, sin poder entrar **ni cerrar sesión**. Está contado
en `DECISIONES.md` §4.14.

**Si alguien se quedó atrapado antes de este arreglo**, se sale borrando las
cookies del sitio o abriendo una ventana privada.

---

## Plantillas de rutina de Fisioterapia

El fisioterapeuta ya no arma cada rutina desde cero. En el expediente, pestaña
**Ejercicios**:

1. **Partir de una plantilla** carga un protocolo preparado («Protocolo
   Lumbalgia», «Escoliosis», «Rehabilitación de esguince de tobillo»…).
2. Se quitan y se añaden ejercicios **para ese paciente**, y se ajustan series,
   dosis, descanso y una nota.
3. **Enviar rutina a la app** guarda el `ExerciseProgram` del expediente y se
   lo notifica al paciente.

**La plantilla no se modifica.** Lo que se ajusta es la rutina de ese paciente.
Si la variante merece reutilizarse, **Guardar como plantilla** la deja
disponible, marcada como tuya; las del catálogo de la clínica no se pueden
sobrescribir, porque son protocolos compartidos.

Es deliberado que guardar sea un paso aparte y no automático. En PROET, de
donde vienen estos datos, cada rutina ajustada se guardaba como plantilla
nueva: su listado tiene hoy 123 entradas con nombre de paciente y los
protocolos buenos acabaron renombrados con `-bkp` para no perderse entre el
ruido.

### El catálogo

Son 296 ejercicios importados de PROET, clasificados por zona del cuerpo
(`src/lib/exercise-region.ts`, deducida del nombre y corregible a mano). El
buscador del selector filtra por nombre y por zona: con un `<select>` de 296
opciones no se puede trabajar.

Para regenerar el catálogo desde un volcado nuevo:

```bash
npx tsx prisma/extraer-catalogo.ts ../proet-datos/datos.json   # depura
npm run seed                                                    # siembra
```

El volcado original **no se versiona** y está en `.gitignore`: 123 de sus 141
programas se titulan con el nombre de un paciente real de otra clínica. Lo que
se versiona es `prisma/catalogo-fisio.json`, que solo tiene nombres de
ejercicio y contenido de plantillas.

### Ilustraciones sin validar

Las imágenes que acompañan a los ejercicios importados son **dibujos generados
y nadie los ha revisado**. Varios no representan el movimiento: el de «rotación
del cuello a la derecha» es una cara mirando al frente.

Por eso van marcadas como `PROVISIONAL` y el aviso aparece en los cuatro
sitios donde alguien podría confiarse:

- al armar la rutina, el fisioterapeuta ve cuántos ejercicios la llevan;
- en el catálogo de Configuración hay un filtro **Sin validar (n)** que es la
  lista de trabajo para sustituirlas;
- el paciente lee, pegado a la ilustración, que es orientativa y que se guíe
  por las indicaciones escritas;
- la hoja impresa repite el aviso al pie, porque sale de la clínica y se queda
  en casa del paciente sin nadie que lo matice.

Al subir material propio desde Configuración el ejercicio deja de estar
marcado. **Antes de enseñar la app a un paciente real hay que sustituir al
menos las de los ejercicios que se prescriban.**

---

## Documentos para imprimir

Los PDF se generan en el servidor (`src/server/pdf/documents.tsx`) y se piden a
`/api/documentos?tipo=…&id=…`, que vuelve a comprobar permisos en cada
descarga. Hay cinco:

| Documento | Quién lo imprime |
|---|---|
| **Receta médica** | el médico desde el expediente, y el paciente desde su app |
| **Indicaciones** | el profesional del área, y el paciente |
| **Rutina de ejercicios** | el fisioterapeuta desde el expediente, y el paciente |
| **Resultado de laboratorio** | laboratorio desde su panel, el profesional tratante y el paciente |
| **Comprobante de pago** | recepción y el paciente |

Todos comparten membrete: isotipo, nombre de la clínica y la sucursal con su
dirección, que es lo que exige la NOM-004 para identificar dónde se expidió el
documento. La sucursal se lee de `Branch`; si no hubiera ninguna, el documento
se emite igual con el nombre de la marca.

### La cédula profesional

Es obligatoria al dar de alta a un profesional en **Usuarios y catálogos ›
Profesionales** (mínimo 4 caracteres; el servidor rechaza el alta sin ella) y
se imprime en la receta, en las indicaciones y en la rutina de ejercicios, en
el bloque del profesional y otra vez en el pie junto a la firma electrónica.

### La rutina se imprime con dibujos

Cada ejercicio de la hoja lleva su ilustración junto a las indicaciones: el
paciente la hace en casa sin nadie delante y sin la app a mano, y un párrafo
describiendo una postura no sustituye a verla. La imagen se lee del
almacenamiento y viaja dentro del PDF; no es un enlace, así que la hoja
funciona impresa y sin conexión.

Cuando un ejercicio no tiene imagen —los cinco de demostración solo traen
video, y una subida en WebP no se puede dibujar en un PDF— el hueco se imprime
igual y dice **«Sin ilustración»**. En blanco parecería que ese ejercicio no
lleva dibujo; el hueco visible es lo que empuja a completar el catálogo.

### Dos decisiones más que conviene conocer

**La rutina se imprime como está guardada, no como está en pantalla.** El botón
solo aparece cuando hay una rutina enviada: si el fisioterapeuta acaba de mover
algo sin enviarlo, entregarle al paciente una hoja distinta de la que ve en su
app sería peor que no imprimir.

**El resultado de laboratorio solo se imprime publicado.** Una hoja con
membrete da por bueno el resultado, y en «Validación» todavía no lo ha firmado
nadie.

### Acentos

Se escriben. Las fuentes estándar del PDF usan WinAnsiEncoding, que incluye
á é í ó ú ñ ü ¿ ¡; se comprobó leyendo el flujo del documento generado. Los
documentos decían «Cedula profesional» y «34 anos» por una precaución heredada
que no hacía falta.

---

## Recursos gráficos pendientes

`public/brand/isotipo.svg` y `public/brand/logo.svg` son **marcadores de
posición**: hay que reemplazarlos por el isotipo vertical y el logotipo
horizontal oficiales de Salud Vital. Faltan también `icon-192.png` e
`icon-512.png` que referencia el manifiesto de la PWA.

**Hay una tercera copia del isotipo**: la función `Isotipo` de
`src/server/pdf/documents.tsx`, que lo dibuja con primitivas vectoriales
porque `@react-pdf` no interpreta archivos SVG y un PNG se vería borroso al
imprimir. Al cambiar el isotipo oficial hay que tocar también esa función, o el
membrete de las recetas seguirá con el provisional.

---

## Alcance

Esta entrega cubre las **Fases 0, 1 y 2** completas del plan de la spec (§16):
**Fisioterapia** (§7.5), **Nutrición** (§7.6 y §8.2, con el criterio de
aceptación §17.5 cubierto de punta a punta), el **chat en tiempo real**
(§7.11 y §8.1), **Psicología** (§7.7 y §8.2: ánimo, buzón y respiración
4-7-8), **Laboratorio** (§7.10 y §9.7, criterio §17.10) y **Farmacia**
(§7.9 y §9.6: catálogo, carrito, pick-up con QR, envío a domicilio,
solicitudes especiales e inventario, criterio §17.6).

De la **Fase 3** está hecho **Marketing** (§9.4: promociones segmentadas con
vista previa en vivo, calendario con vistas y clics, pausar y duplicar;
criterio §17.9) y **Usuarios y catálogos** (§9.8: personal y roles,
profesionales con su agenda, servicios y precios, sucursales y espacios,
catálogo de ejercicios, y las políticas de la clínica —ventana de cancelación,
vigencias y envío de farmacia— ahora editables desde el panel).

Queda pendiente un punto de §9.8: las **plantillas de notificación**. El texto
de cada aviso se compone hoy donde ocurre el hecho y volverlo editable es un
rediseño, no un formulario más; está explicado en `DECISIONES.md`.

El detalle está al final de [`DECISIONES.md`](DECISIONES.md).

---

## Despliegue en Railway

La app corre en **una sola instancia** con SQLite y archivos en disco, así que
el despliegue necesita un **volumen**: el disco del contenedor de Railway se
borra en cada despliegue y sin él se perderían la base y todo lo que suban los
pacientes (fotos del diario, adjuntos del chat, videos de ejercicios).

### 1. Volumen

Crea un volumen en el servicio y móntalo en **`/data`**.

### 2. Variables de entorno

Toma [`.env.example`](.env.example) como base y cambia estas cuatro:

| Variable | Valor |
|---|---|
| `DATABASE_URL` | `file:/data/prod.db` |
| `STORAGE_LOCAL_DIR` | `/data/storage` |
| `APP_SECRET` | uno nuevo: `openssl rand -base64 48` |
| `LAB_API_KEY` | uno nuevo, si vas a usar el endpoint de laboratorio |

Y, para cobrar de verdad, las tres de Stripe
([arriba](#cobrar-de-verdad-con-stripe)) más `PAYMENT_PROVIDER=stripe`.

`PORT` lo inyecta Railway y Next lo respeta solo. No definas `NODE_ENV`:
Railway ya lo pone en `production`, y de ahí depende que la cookie de sesión
salga con `Secure`.

> `APP_SECRET` firma las sesiones, los QR de llegada y las URLs de archivos.
> Si lo cambias después, se invalidan todas las sesiones abiertas y los QR en
> circulación.

### 3. Versión de Node

La fija [`.nvmrc`](.nvmrc) en **22**. Nixpacks usa Node 18 por defecto, y ahí
ni Next 16 ni Prisma 7 ni `better-sqlite3` llegan a instalarse. Si en el log de
build vuelves a ver `nodejs-18`, añade la variable `NIXPACKS_NODE_VERSION=22`,
que tiene prioridad sobre todo lo demás.

### 4. Build y arranque

Ya están en [`railway.json`](railway.json); Railway los toma solos:

```
build:  npm run build
start:  npm run start:railway
```

`start:railway` encadena cuatro cosas en orden:

1. `node scripts/check-env.mjs` — se detiene si falta `DATABASE_URL` o
   `APP_SECRET`, y avisa si las rutas apuntan al disco del contenedor en vez
   del volumen. Va primero a propósito: sin él, `migrate deploy` crearía una
   base nueva en el disco efímero y la app arrancaría "bien", vacía, para
   borrarse en el siguiente despliegue.
2. `prisma migrate deploy` — aplica las migraciones. Va en el arranque y no en
   el build porque el volumen **solo está montado en tiempo de ejecución**.
3. `tsx prisma/seed-if-empty.ts` — carga el escenario de demostración **solo si
   la base está vacía**. Es idempotente a propósito: el contenedor se reinicia
   por cosas que no son un despliegue, y `prisma/seed.ts` empieza borrando
   todas las tablas, así que llamarlo sin comprobar tiraría lo que el cliente
   hubiera capturado.
4. `next start`.

### 5. Después del primer despliegue

Entra con `admin@saludvital.mx` / `SaludVital2026` y **cambia las contraseñas
de demostración** desde Usuarios y catálogos → Usuarios. Son públicas: están en
este README.

### Notas

- **Una sola réplica.** `railway.json` fija `numReplicas: 1`. El bus de eventos
  del tiempo real vive en memoria del proceso y SQLite es un archivo único: con
  dos réplicas, los avisos no cruzarían entre ellas y las escrituras
  competirían. Escalar implica mover el bus a Redis y la base a PostgreSQL;
  está explicado en [`DECISIONES.md`](DECISIONES.md) §1.1 y §1.3.
- **`prisma` y `tsx` están en `dependencies`, no en `devDependencies`.** No es
  un descuido: los dos hacen falta *en tiempo de ejecución* para el paso de
  migraciones y el de siembra.
- **La instalación usa `npm install`, no `npm ci`** ([`nixpacks.toml`](nixpacks.toml)).
  El `package-lock.json` se genera en Windows, donde npm no registra las
  dependencias opcionales de otras plataformas: `sharp` arrastra
  `@img/sharp-wasm32`, que pide `@emnapi/runtime`, y esa entrada nunca llega al
  archivo. En Linux `npm ci` la busca, no la encuentra y aborta. El arreglo de
  fondo es generar el lock en Linux —en un CI, por ejemplo—; mientras tanto
  `npm install` resuelve lo que falte sin renunciar al resto del lock.
- **Respaldo.** No hay ninguno automático. Para bajarte la base:
  `railway run cat /data/prod.db > respaldo.db`.
- **`npm start` hace lo mismo que `start:railway`.** No es redundancia: si
  Railway dejara de leer `railway.json` —está deprecado— caería al `npm start`
  por defecto, que antes era solo `next start` y se habría saltado en silencio
  las migraciones, la siembra y la comprobación de variables. La app habría
  arrancado "bien", vacía. Con los dos comandos equivalentes, da igual cuál
  elija. Para arrancar sin esos pasos: `npm run start:next`.
- **Pendiente: migrar a Infrastructure as Code.** Railway marcó `railway.json`
  como deprecado y en su lugar quiere `.railway/railway.ts`
  (`railway config migrate --variables=unmanaged`). No está hecho porque exige
  añadir el paquete `railway` como dependencia y un *cutover*, y porque el
  archivo que genera **no declara el volumen**: aplicarlo tal cual podría
  llevarse la base. Cuando se haga, hay que declarar el volumen en `/data`
  antes de `railway config apply`.

---

## Avisos normativos

Los datos de salud son **datos personales sensibles** (LFPDPPP). El sistema
implementa aviso de privacidad con consentimiento expreso, bitácoras de acceso
(`AccessLog`) y de auditoría (`AuditLog`), notas inmutables con adendas
(NOM-004-SSA3-2012) y control de acceso por rol (NOM-024-SSA3-2012).

La "firma electrónica" de las recetas es una **firma interna verificable**
(hash SHA-256 + sello de tiempo), **no la e.firma del SAT**. Los medicamentos
controlados quedan fuera de la receta digital.

**Consideraciones normativas a validar con asesoría legal.**
