# Decisiones · Salud Vital

Registro de las decisiones tomadas donde la especificación dejaba la opción
abierta (§10 de las instrucciones, §18 de la spec) y de las desviaciones
conscientes respecto al stack propuesto, con su motivo y su ruta de salida.

Última actualización: 1 de diciembre de 2026.

---

## 1. Desviaciones de stack

### 1.1 PostgreSQL → SQLite (con Prisma)

**Decisión:** la base de datos es SQLite a través de Prisma 7 con el adaptador
`@prisma/adapter-better-sqlite3`.

**Motivo:** la máquina de desarrollo no tiene Docker ni PostgreSQL, y el
requisito acordado con el cliente fue que el proyecto arranque con
`npm install && npm run dev` sin dependencias externas.

**Consecuencias en el modelo:** SQLite no soporta `enum` ni listas escalares de
Prisma. Por eso:

- Los enumerados son columnas `String` y viven como uniones de TypeScript en
  [`src/lib/enums.ts`](src/lib/enums.ts), validadas con Zod en los bordes.
- Las listas se guardan como JSON (`Referral.sharedItems`, `LabStudy.values`,
  `Prescription.items`, `NutritionPlan.days`, `PharmacyOrder.lines`) o como CSV
  (`User.roles`, `User.branchIds`, `Notification.channels`).

**Ruta de salida a PostgreSQL:** cambiar `provider` en `prisma/schema.prisma`,
sustituir el adaptador por `@prisma/adapter-pg`, convertir las columnas de
enumerado a `enum` de Prisma y las de JSON a `Json`/`jsonb`. La capa de
aplicación no cambia porque ya trabaja con las uniones de `enums.ts`.

### 1.2 Auth.js (NextAuth) → sesiones propias en base de datos

**Decisión:** autenticación propia en [`src/lib/auth.ts`](src/lib/auth.ts):
tabla `Session`, cookie `httpOnly` + `SameSite=Lax`, contraseñas con **argon2**
(`@node-rs/argon2`).

**Motivo:** la spec pide explícitamente *sesiones en base de datos*. Auth.js v5
con el proveedor de credenciales obliga a estrategia JWT, así que cumplir el
requisito tal cual habría significado pelearse con el adaptador. La
implementación propia es más corta, hace exactamente lo pedido y deja el
control del bloqueo por intentos fallidos y de la duración diferenciada.

**Lo que sí se implementó de lo pedido:** argon2, sesiones en base de datos,
expiración más corta para personal (8 h) que para pacientes (14 días), bloqueo
tras 5 intentos fallidos durante 15 minutos, y mensajes de error genéricos que
no revelan si la cuenta existe.

**Pendiente:** OTP por correo está implementado solo para recuperación de
contraseña; falta el segundo factor obligatorio para `SUPERADMIN` y opcional
para profesionales.

### 1.3 Postgres `LISTEN/NOTIFY` → bus de eventos en proceso

**Decisión:** [`src/lib/events.ts`](src/lib/events.ts) expone `publish` /
`subscribe` sobre un `EventEmitter`, y `/api/events` los sirve por SSE.

**Motivo:** `LISTEN/NOTIFY` requiere PostgreSQL. El contrato es el mismo.

**Ruta de salida:** sustituir ese módulo por una implementación con Redis
Pub/Sub o `LISTEN/NOTIFY`. Nadie más lo toca.

**Límite actual:** funciona con una sola instancia de Node. Con varias réplicas
los eventos no cruzarían de proceso.

### 1.4 `pg-boss` → planificador en proceso

**Decisión:** [`src/server/jobs.ts`](src/server/jobs.ts) corre cada 5 minutos
desde `instrumentation.ts`: inasistencias, recordatorios de 24 h, vencimiento
de referencias, estado de promociones y purga de sesiones.

**Motivo:** `pg-boss` necesita PostgreSQL.

**Ruta de salida:** `runScheduledJobs()` es una función pura de efectos; se
puede llamar desde `pg-boss`, desde un cron del sistema o desde un endpoint
protegido sin cambiar nada más.

### 1.5 S3/MinIO → almacenamiento local

**Decisión:** [`src/lib/storage.ts`](src/lib/storage.ts) implementa
`StorageAdapter` con disco local bajo `./storage`, **fuera de `public/`**. Toda
descarga pasa por `/api/archivos` con URL firmada (HMAC) de 5 minutos y sesión
activa.

**Ruta de salida:** implementar `StorageAdapter` con el SDK de S3 y cambiar la
instancia exportada.

**Pendiente respecto a la spec:** no hay cifrado en reposo (el disco local no lo
ofrece) ni antivirus. Ambos entran con el adaptador de S3.

### 1.6 Pagos

`MockPaymentProvider` es el predeterminado y permite recorrer el flujo
completo. La interfaz `PaymentProvider` está lista para Stripe, Conekta,
Mercado Pago u Openpay. **El adaptador de Stripe aún no está implementado**: si
se configura `PAYMENT_PROVIDER=stripe`, el sistema avisa en consola y sigue con
el mock en lugar de fallar al arrancar.

**Truco de prueba:** con CVV `000` el mock rechaza la tarjeta, para poder
recorrer el camino de error.

### 1.7 Notificaciones

- **In-app:** real (tabla `Notification` + SSE).
- **Correo:** adaptador que escribe en consola. Mailpit requiere Docker; basta
  con cambiar `MAIL_DRIVER=smtp` y `SMTP_URL` cuando lo haya.
- **WhatsApp:** adaptador simulado que registra en consola, como pide la spec.
- **Web push:** la interfaz y el service worker están listos; sin llaves VAPID
  configuradas el canal solo registra. Falta el registro de suscripciones.

---

## 2. Reglas de negocio que la spec dejaba abiertas

### 2.1 Cancelación con menos de 24 h

**Decisión:** `NO_CREDIT` (la opción más conservadora, como indica la
instrucción 5). El paciente pierde el pago.

Desde la Fase 3 **se edita en el panel**, en Usuarios y catálogos → Políticas:
la ventana de antelación (1–168 h), qué pasa fuera de ella (`NO_CREDIT`,
`PARTIAL_CREDIT` o `FULL_CREDIT`) y el porcentaje del saldo parcial.
`CANCELLATION_LATE_POLICY` se sigue leyendo del entorno, pero ya solo como
valor **inicial**: en cuanto alguien guarda desde el panel, manda la base. Así
ninguna instalación cambia de comportamiento al actualizar y a la vez deja de
hacer falta un despliegue para mover la política.

La regla sigue viviendo en [`src/lib/policies.ts`](src/lib/policies.ts) como
función pura y con pruebas; lo único que cambió es de dónde salen los números.

**Inasistencia (`NO_SHOW`):** no genera cargo adicional ni saldo a favor. La
cita se marca automáticamente 30 minutos después de su hora de término.

### 2.2 Orden de autorización vs. aceptación en referencias

**Decisión:** la propuesta de la spec — **primero autoriza el paciente**.

El profesional destino ve nombre del paciente, área de origen y motivo en
cuanto se crea la referencia, pero `getSharedBundle` rechaza la lectura
mientras el estado no sea `AUTHORIZED`, `ACCEPTED` o `SCHEDULED`. Se verifica en
el servidor, no solo en la interfaz.

### 2.3 Quién puede ver el chat

**Decisión:** solo el profesional tratante, no su área. El modelo `ChatThread`
es único por par (paciente, profesional).

**Horario de atención:** no se restringe; en su lugar el chat muestra de forma
fija el aviso de que no es para urgencias. Psicología tiene el chat **apagado
por defecto** (`Professional.chatEnabled = false` para esa especialidad), que es
lo que sugiere la spec.

### 2.4 Vigencia de referencias

30 días, 90 días o "hasta el alta". "Hasta el alta" se modela como
`expiresAt = null`: no vence por tiempo, solo por revocación del paciente.

### 2.5 Facturación electrónica (CFDI 4.0)

Fuera de alcance, como indica la spec. El comprobante PDF lleva la leyenda "Este
comprobante no es una factura fiscal (CFDI)". El modelo `Patient` admite añadir
datos fiscales sin migración destructiva.

### 2.6 Firma electrónica

Firma interna verificable: `SHA-256(contenido | autor | sello de tiempo |
secreto)`, en [`src/lib/crypto.ts`](src/lib/crypto.ts). **No es e.firma del
SAT** y así se declara en el pie de cada PDF. Los medicamentos controlados
quedan fuera de la receta digital.

### 2.7 Multisucursal

El modelo soporta varias sucursales (`Branch`, `User.branchIds`,
`Promotion.branchIds`, `Room.branchId`). Los **precios y el catálogo son
globales**, no por sucursal. Los datos semilla tienen una sola sucursal
(Sucursal Centro), así que el filtro por sucursal existe en el modelo pero no
se ejerce en la interfaz.

El editor de marketing sí deja elegir sucursales, y no marcar ninguna
significa "todas" —es lo que el prototipo enseña como "Todas las
sucursales"—. Lo que todavía **no** hace el reparto es filtrar por la sucursal
del paciente: con una sola sucursal sembrada no habría forma de notar la
diferencia, y elegir ahora si el criterio es la sucursal donde se atiende o la
más cercana sería adivinar. El dato ya se guarda, así que añadirlo es una
condición más en `getPromotionsForPatient`.

### 2.8 Envío a domicilio en farmacia

$49 fijos (`HOME_DELIVERY_FEE`), sin zonas de cobertura ni repartidor
asignado. Las ventanas horarias las genera `deliveryWindows()` a partir de la
hora: "Hoy de 16:00 a 19:00" solo se ofrece antes de las 15:00, y siempre las
dos de mañana. Son cadenas, no un modelo de rutas. Queda para definir con
operaciones.

En el mismo apartado: una solicitud especial sin respuesta expira a los
**3 días** (`SPECIAL_REQUEST_TTL_DAYS`), que es la "X" que la spec §6.3 deja
configurable.

### 2.9 Retención del expediente

No hay borrado físico: el modelo usa estados y bitácoras, nunca `DELETE` sobre
contenido clínico. **Falta implementar** la política de archivo a 5 años que
exige la NOM-004.

---

## 3. Decisiones de implementación que conviene conocer

### 3.1 Zona horaria

El servidor de desarrollo está en `America/Mazatlan` y la clínica en
`America/Mexico_City`: una hora de diferencia. Construir fechas con
`setHours()` dejaba las citas corridas una hora al mostrarlas.

**Solución:** `clinicWallTime()`, `startOfDay()`, `endOfDay()` y
`clinicTimeOnDay()` en [`src/lib/format.ts`](src/lib/format.ts) convierten horas
de pared de la clínica a instantes reales usando `Intl`, respetando el horario
de verano. El seed, el motor de disponibilidad y la reserva usan esas
funciones. La zona se configura con `CLINIC_TIMEZONE` y
`NEXT_PUBLIC_CLINIC_TIMEZONE`.

### 3.2 Doble reserva

La reserva vuelve a verificar el choque **dentro de la transacción**, no solo al
calcular la disponibilidad. Hay una prueba de integración
([`tests/integration/double-booking.test.ts`](tests/integration/double-booking.test.ts))
que lanza seis reservas simultáneas del mismo horario y comprueba que
exactamente una gana.

Si el pago en línea ya se cobró y el lugar se pierde en esa carrera, se emite el
reembolso automáticamente antes de devolver el error.

### 3.3 QR de llegada

Token firmado con HMAC que contiene `appointmentId:nonce` y caduca al terminar
la cita. Es de **un solo uso**: al registrarse la llegada el `qrNonce` se rota,
de modo que una captura de pantalla del QR deja de servir. Solo es válido desde
2 horas antes del inicio.

El botón "Simular escaneo" solo existe con `NODE_ENV=development`.

### 3.4 Formato de fechas

`es-MX` devuelve "mié, 25 de nov." mientras que el prototipo usa "Mié 25 nov" y
"Miércoles 25 de noviembre". Las funciones de `format.ts` normalizan puntos,
comas y el "de" sobrante para respetar el formato del prototipo.

### 3.5 El aviso de una referencia tras decidirla

Toda *server action* refresca la ruta actual. Como la tarjeta de la referencia
deja de renderizarse en cuanto el paciente decide, el mensaje "Autorizado.
Nutrición ya puede ver la información compartida." desaparecía al instante.

**Solución:** `getPendingReferrals` también devuelve las referencias decididas
en los últimos dos minutos, con su `outcome`. La tarjeta se renderiza en modo
resultado desde el servidor, así que el aviso sobrevive al refresco y se va
solo en la siguiente carga.

### 3.6 Orígenes de desarrollo

Next 16 bloquea sus propios recursos de desarrollo cuando el origen no coincide
con el del servidor. Playwright entra por `127.0.0.1`, lo que impedía que React
hidratara y hacía fallar todas las pruebas de interacción. Se resolvió con
`allowedDevOrigins` en `next.config.ts` y usando `localhost` como `baseURL`.

### 3.7 Recursos gráficos

`public/brand/isotipo.svg` y `public/brand/logo.svg` son **marcadores de
posición**. Deben reemplazarse por los archivos oficiales de Salud Vital.
Faltan también `icon-192.png` e `icon-512.png` que referencia el manifiesto.

---

## 4. Alcance entregado

Esta entrega cubre las **cuatro fases** del plan de la spec (§16).

**Verificación:** 66 pruebas unitarias y de integración (Vitest) y 106 de
extremo a extremo (Playwright, escritorio y móvil), todas en verde, más
`tsc --noEmit`, `eslint --max-warnings 0` y `next build` sin errores.

**Completo:** base técnica, sistema de diseño, autenticación y roles, `can()`,
las tres entradas, bus SSE, adaptadores simulados; agendar con pago, confirmar,
cancelar con saldo a favor, reagendar; QR de llegada y recepción con lector y
check-in en tiempo real; agenda del profesional; expediente por área con notas
SOAP firmadas y documentos; recetas e indicaciones en PDF; referencia interna
completa con consentimiento, vigencia y bitácora; Inicio, Mis citas, Mi salud,
Medicina y Privacidad del paciente; Operación, Finanzas y Consultorios.

**De la Fase 2, ya terminado:**

- **Fisioterapia** (§7.5): rutina del día con video por ejercicio, marcado de
  completados y adherencia real en el expediente.
- **Nutrición** (§7.6 y §8.2): plan de la semana con selector L–D y metas
  diarias; diario con foto de comida (cámara en móvil, compresión en el
  cliente) y retroalimentación de la nutrióloga; avances con gráfica de peso,
  registro diario y medidas. Del lado profesional: editor del plan por día y
  tiempo de comida, revisión del diario y captura de la medición de consulta.
  Cubre el criterio de aceptación §17.5 de punta a punta.
- **Chat** (§7.11 y §8.1): conversación en tiempo real con separadores de día,
  adjuntos, tarjetas de ejercicio, respuestas rápidas por área, "escribiendo…",
  confirmación de lectura, envío optimista con reintento y paginación por
  cursor. El mismo componente sirve al paciente y al profesional.
- **Psicología** (§7.7 y §8.2): registro diario de ánimo con tira de siete
  días; buzón con filtros y las cuatro variantes de recurso —reflexión con
  favoritos, ejercicio con la guía visual de respiración 4-7-8, actividad con
  fecha de entrega y respuesta privada, y PDF descargable—. Del lado
  profesional: tendencia de ánimo de dos semanas, envío de recursos y lectura
  de las respuestas. Nada de esta área sale de ella (§4.2 regla 4).
- **Laboratorio** (§7.10 y §9.7): seguimiento del estudio por sus cuatro
  etapas, aviso configurable, resumen de analitos con bandera y descarga del
  PDF. En el panel del área: cola filtrable por etapa, registro de la toma de
  muestra, captura de valores con bandera deducida del rango y "Validar y
  publicar" con aviso al paciente y al médico solicitante. Cubre el criterio
  de aceptación §17.10 de punta a punta.
- **Farmacia** (§7.9 y §9.6): catálogo con buscador, categorías y carrito;
  solicitud especial con receta adjunta y su ida y vuelta de cotización;
  pedido con pick-up o envío a domicilio, cobro por la pasarela e historial
  con el QR de recolección. En el panel del área: cola de pedidos por estado
  con aviso al paciente en cada cambio, bandeja de cotizaciones, catálogo e
  inventario y la entrega del pick-up leyendo el QR o capturando el folio.
  Cubre el criterio de aceptación §17.6 de punta a punta.

Con esto la **Fase 2 queda completa**.

**De la Fase 3, ya terminado:**

- **Marketing** (§9.4): editor de promociones con vista previa en vivo dentro
  de un marco de teléfono, calendario con vigencia, audiencia, vistas, clics y
  tasa de clics, switch de activa, editar y duplicar. La audiencia se elige
  entre los tres segmentos de la spec y el editor dice a cuántos pacientes
  alcanza **antes** de publicar. Cubre el criterio de aceptación §17.9 de punta
  a punta.
- **Usuarios y catálogos** (§9.8): personal con sus roles, sucursales,
  contraseña y desbloqueo; profesionales con especialidad, cédula y agenda
  semanal por sucursal; servicios con precio, duración y horarios ofrecidos;
  sucursales y espacios; catálogo de ejercicios con video; y las políticas de
  la clínica (ventana de cancelación, vigencias y envío de farmacia), que
  dejaron de ser constantes del código.

Con esto la **Fase 3 queda completa** salvo lo anotado abajo.

**Pendiente:** las plantillas de notificación que menciona §9.8. Hoy el texto
de cada aviso se compone en el sitio donde ocurre el hecho —la cita que se
confirma, el estudio que se publica— y no hay modelo de plantillas. Volverlas
editables es un rediseño de las ~15 llamadas a `notify()` y de su
previsualización, no un formulario más; conviene decidir antes con el cliente
qué avisos quiere poder reescribir y cuáles no.

### 4.0 La bandera del laboratorio se deduce dos veces

`inferLabFlag` (`src/lib/lab-flag.ts`) lee rangos como "70 – 99", "< 200" o
"> 40" y devuelve Normal, Alto o Bajo. El formulario de captura la calcula
mientras se escribe, para que quien captura vea en el momento lo que va a
quedar, y la server action **la vuelve a calcular** al guardar.

No es duplicación por descuido: lo que el cliente manda no se cree. Pero sí
se respeta la bandera elegida a mano, porque hay rangos que ningún parser
entiende ("negativo", "ligeramente turbio") y el criterio del laboratorio
manda sobre el texto del rango.

### 4.1 Cómo cargan sus datos las pestañas del expediente

`RecordWorkspace` es un componente de cliente, así que las pestañas no pueden
recibir los datos como propiedad desde la página. Cada una los pide con su
propio cargador (`loadPlanEditor`, `loadDiaryForReview`, `loadMeasurements`,
`loadPsicoInbox`), que vuelve a comprobar el permiso en el servidor: el
cliente nunca decide qué puede ver. El gancho compartido es
`components/pro/record/use-remote.ts`, que **deriva** el estado de carga en
vez de escribirlo, para no llamar a `setState` de forma síncrona dentro de un
efecto.

Al recargar conserva los datos anteriores en lugar de volver al esqueleto. No
es cosmético: si la pestaña se desmontara entre guardar y recibir los datos
nuevos, el formulario que acaba de enviarse perdería su estado —incluido el
mensaje de confirmación— y el usuario no sabría si el envío funcionó.

### 4.2 El canal SSE no transporta mensajes de chat

El evento `chat:message` solo lleva el identificador del hilo y del mensaje.
Cuando llega, el cliente pide las novedades con `pullThreadUpdates`, que
vuelve a comprobar el permiso y devuelve el contenido.

Son dos viajes en vez de uno, a cambio de dos cosas que valen la pena: el bus
de eventos nunca guarda ni reparte información clínica —así una suscripción
mal dirigida no filtra nada— y una reconexión perdida no deja huecos, porque
cada consulta arrastra todo lo ocurrido desde la última marca de tiempo. Por
la misma razón hay un refresco de respaldo cada 20 segundos: si el canal se
cayó sin avisar, la conversación se pone al día igual.

### 4.3 Presencia "en línea" en memoria del proceso

No hay tabla de presencia. Cada pantalla de chat abierta deja un latido en un
`Map` del proceso (`src/server/queries/chat.ts`) y de ahí sale "en línea" o
"última vez hace 7 min". Es el mismo compromiso que el bus de eventos: con
varias instancias habría que mudarlo a Redis. La consecuencia visible es que
tras reiniciar el servidor todos aparecen desconectados hasta que vuelven a
abrir una conversación, lo cual es correcto aunque sea abrupto.

### 4.4 Envío optimista y cambio de sesión

La burbuja aparece antes de que el servidor confirme, y si la acción falla se
queda marcada en rojo con "Reintentar" y "Descartar" en vez de desaparecer
llevándose lo escrito.

Esto tiene una consecuencia para las pruebas: ver el texto en pantalla **no**
significa que esté guardado. La prueba de extremo a extremo que cambia de
sesión a mitad del flujo espera a que la burbuja optimista desaparezca antes
de borrar las cookies; si no, la petición en vuelo se queda sin sesión y el
mensaje se pierde.

### 4.5 El contador del carrito necesita turnos, no solo optimismo

El carrito de farmacia vive en estado de cliente y cada acción devuelve el
carrito completo tal como quedó en la base. Pintar la cantidad nueva antes de
que conteste el servidor no es solo estética: el `Stepper` calcula el
siguiente número a partir del que tiene pintado, así que esperando la
respuesta dos toques seguidos mandarían dos veces la misma cantidad.

Pero el optimismo por sí solo introduce un fallo peor. Bajar de 2 a 1 y que
llegue tarde la respuesta del «2» devuelve el contador a 2 **solo**, sin que
nadie lo haya tocado. Por eso cada cambio toma un turno (`turno.current`) y la
respuesta solo se aplica si al llegar sigue siendo el último; si no, se
descarta. Es la misma idea del `nonce` de `use-remote.ts`, y vale para
cualquier estado local que se reconcilie con respuestas que pueden cruzarse.

Si el servidor rechaza el cambio —por existencias, normalmente— se vuelve a la
versión anterior y se avisa con un *toast*.

### 4.6 "Surtir en farmacia" cruza la receta con el catálogo por nombre

`Prescription.items` guarda el medicamento como **texto libre**
("Naproxeno 250 mg"), que es lo que la spec §5 define y lo que el médico
escribe. No hay una llave hacia `Product`.

Así que `fillFromPrescription` compara nombres, y lo que no encuentra lo
devuelve en `missing` para decírselo al paciente y ofrecerle la solicitud
especial, en vez de dejarlo creer que ya tiene todo en el carrito.

Es una heurística, y se nota: un cambio de presentación en el catálogo puede
dejar de hacer juego. La salida definitiva es un campo `productId` opcional en
cada renglón de la receta, que el recetario llenaría cuando el medicamento sí
esté en el catálogo de la clínica. Queda para definir con el equipo médico.

### 4.7 Un segmento se define una sola vez, como filtro de Prisma

Una audiencia de marketing aparece en dos sitios que tienen que decir lo
mismo: la cifra que el editor enseña antes de publicar ("alcanza hoy a 7
pacientes") y la decisión de enseñarle o no el banner a cada paciente al
cargar su Inicio. Si cada uno trae su propia consulta, nada impide que la
promesa y el reparto se separen sin que salte ningún error.

Por eso [`src/server/queries/segments.ts`](src/server/queries/segments.ts)
define cada audiencia como un `Prisma.PatientWhereInput` y nada más. Contar el
segmento es `count({ where })`; saber si alguien pertenece es
`count({ where: { id, ...where } }) > 0`. Mover "activo de Fisioterapia" de 90
a 60 días es una línea, y las dos cosas se mueven juntas.

El coste es una consulta por audiencia viva en vez de un `count` agregado a
mano. Son una o dos por carga de Inicio y la condición va por índice.

### 4.8 La vista previa no es una maqueta del banner: es el banner

La spec §9.4 pide que la previa sea "idéntica al banner real". Reproducir el
markup dentro del panel cumple el primer día y miente el segundo, en cuanto
alguien retoque el carrusel del paciente.

Así que el banner salió a
[`promo-slide.tsx`](src/components/app/home/promo-slide.tsx) y lo usan los dos:
el carrusel y el marco de teléfono del editor. Lo único que cambia entre ellos
es el botón —enlace de verdad en la app, texto inerte en la previa—, y entra
como `ReactNode`. Si el banner cambia, la previa cambia con él porque es el
mismo componente.

### 4.9 El estado de una promoción no viene del formulario

`Promotion.status` es un dato derivado: lo dictan las fechas y el switch. Si
el cliente pudiera mandarlo, se podría marcar como "Publicada" algo que
empieza la semana que viene.

Por eso `savePromotion` solo acepta un booleano (`publish`) y calcula el
estado con `promotionStatusFor`, la misma función pura que usa cada cinco
minutos el planificador de `jobs.ts`. Un borrador no se publica solo al llegar
su fecha —mientras nadie apriete "Publicar en la app" se queda donde está—,
pero una promoción finalizada a la que le extienden la vigencia vuelve sola.

En la misma línea, el **destino del botón** es una lista cerrada
(`PROMOTION_TARGETS`) y no un campo de texto. Ese enlace se pinta en el Inicio
de todo el padrón: un campo abierto sería un error de dedo que lleva a una
pantalla inexistente, o una redirección a cualquier sitio desde dentro de la
app.

### 4.10 Las políticas se configuran; las reglas siguen siendo puras

§9.8 pide poder editar "políticas (cancelación, vigencias)". Lo fácil habría
sido que `policies.ts` leyera la base: una línea y listo. Pero entonces cada
regla necesitaría una base de datos para probarse, y `policies.test.ts` —que
cubre las tres políticas de cancelación— dejaría de poder correr sola.

Así que la separación es: [`lib/policies.ts`](src/lib/policies.ts) son
funciones puras que **reciben los números por parámetro**;
[`lib/settings.ts`](src/lib/settings.ts) describe qué se puede configurar, con
sus rangos y su valor por defecto; y
[`server/queries/settings.ts`](src/server/queries/settings.ts) resuelve el
valor vivo leyendo `AppSetting` y cayendo al valor por defecto si lo guardado
está corrupto o fuera de rango. El formulario del panel se dibuja solo a
partir de `SETTING_GROUPS`, y el servidor valida contra esos mismos rangos:
una ventana de 900 horas no entra ni escribiéndola a mano en la petición.

`getSettings()` va envuelto en `cache()` de React, así que dentro de una misma
petición se consulta una vez aunque la pidan la página, un cargador y una
acción.

### 4.11 Una política que cambia tiene que cambiar también lo que se promete

Al mover la ventana de cancelación al panel apareció un error que llevaba ahí
desde la Fase 1: la hoja de cancelación del paciente tenía escrito a mano
*"Si cancelas con más de 24 horas…"*. Cambiar la política a 48 h habría dejado
a la app prometiendo una cosa y haciendo otra, sin que ninguna prueba fallara.

Ahora el párrafo lo compone `cancellationNotice()` —la misma función pura, con
los valores vigentes— y viaja en el DTO de Mis citas. La pantalla de Políticas
enseña ese mismo párrafo mientras se edita: es la forma de ver la consecuencia
de mover un número antes de guardarlo. La prueba de extremo a extremo cierra
el círculo: cambia la ventana a 48 h y comprueba que Mariana lee "más de 48
horas" y ya no "24".

La lección general, que vale para el resto del sistema: si un número es
configurable, ningún texto de cara al usuario puede repetirlo a mano.

### 4.12 Candados para no quedarse fuera

Superadministración puede editar su propia cuenta, y eso abre dos formas de
dejar el sistema sin quien lo administre: quitarse el rol o apagarse a uno
mismo. Las dos se rechazan en el servidor, igual que quitarle el rol al último
superadmin activo que queda.

En la misma línea, un servicio o un espacio con citas no se borra —se
desactiva, y el formulario lo dice—; y un ejercicio que está en la rutina de
alguien no se puede borrar, porque dejaría un hueco en su programa y el
historial de adherencia apuntando a nada.

**Fuera de alcance a propósito:** los productos de farmacia no se administran
aquí aunque §9.8 los mencione. Ya tienen su catálogo en `/admin/farmacia`,
junto a la cola de pedidos y las existencias, que es donde los toca a diario
quien los surte. Duplicarlos habría significado dos sitios donde cambiar un
precio; la pestaña de Servicios enlaza allá en vez de repetirlo.

### 4.13 La ilustración viaja dentro del PDF, no como enlace

La hoja de ejercicios es lo que el paciente se lleva a casa, y ahí no hay app
ni conexión. Así que el dibujo no puede ser una URL firmada que el visor vaya
a buscar —caducan a los cinco minutos y en papel no hay nada que buscar—: se
leen los bytes del almacenamiento y se incrustan en el documento.

Eso obliga a resolver tres cosas que una `<img>` del navegador perdona:

- **El formato se deduce de los primeros bytes**, no de la extensión de la
  clave. `@react-pdf` solo dibuja PNG y JPEG, y el sistema admite además WebP
  en las subidas (`ALLOWED_MIME`): una clave mal nombrada reventaría la
  generación entera de la hoja.
- **Un dibujo que falta no tumba la descarga.** Sin imagen, con el archivo
  perdido o con un formato que no se puede dibujar, ese ejercicio sale con su
  hueco y el resto de la rutina se imprime. La hoja vale más sin un dibujo que
  sin salir.
- **El hueco se imprime y dice que falta.** Dejarlo en blanco haría pensar que
  ese ejercicio no lleva ilustración. Es la misma idea que el filtro «Sin
  validar» del catálogo: lo que no se ve no se sustituye.

La caja mide siempre 108 × 81 pt aunque el dibujo falte o venga con otra
proporción, para que la columna de texto arranque a la misma altura en todas
las filas. De los 524 pt útiles de la página se lleva 108; las casillas de los
días, 123; y quedan unos 255 para el texto, donde entran en cuatro renglones
las indicaciones más largas del catálogo.

La prueba de extremo a extremo no mira la pantalla: carga una plantilla del
catálogo, envía la rutina, descarga el PDF y cuenta sus objetos imagen, que
deben ser tantos como ejercicios. Un `<Image>` que no encuentra sus bytes no
deja rastro ni error, y una hoja sin dibujos se vería perfectamente bien.

### 4.14 Una entrada que rebota necesita a dónde rebotar

`/` mandaba al usuario a su entrada según el rol, y cada entrada devolvía a
`/` a quien no cumpliera sus requisitos. Las dos reglas son razonables por
separado y juntas son un ciclo: un profesional con el rol puesto y la ficha
todavía sin crear iba `/` → `/pro` → `/` hasta que el navegador cortaba con
ERR_TOO_MANY_REDIRECTS.

Lo peor no era no entrar, era no poder salir. `/login` también redirige a
quien ya tiene sesión, así que la cuenta quedaba atrapada: la única salida
era borrar las cookies del sitio a mano.

El hueco aparece porque el alta de un profesional son dos pasos —el usuario
con su rol en **Personal**, la ficha con especialidad, cédula y agenda en
**Profesionales**— y entre uno y otro la cuenta ya existe y ya puede iniciar
sesión. No es un estado inválido: es un alta a medias, que es justo lo que la
app tenía que saber decir.

La corrección es que nadie prometa un destino que otra pantalla va a
rechazar. `homePathFor` pasó de recibir los roles a recibir al usuario, y de
devolver siempre una ruta a devolver `null`: `/app` pide expediente y `/pro`
pide ficha, y el rol no los garantiza. Cuando no hay destino, se va a
`/sin-acceso`, la única pantalla del sistema que no redirige a ningún lado
teniendo sesión —existe precisamente porque el resto sí lo hace—: dice qué
falta y ofrece cerrar sesión. En cuanto administración completa la ficha, esa
misma pantalla manda al usuario a su entrada, así que nadie tiene que
acordarse de la URL.

La regla salió a [`lib/landing.ts`](src/lib/landing.ts), sin base de datos y
sin `server-only`, por lo mismo que `policies.ts` y `permissions.ts`: es pura
y conviene poder probarla sola. Equivocarse aquí no da un error visible en
ningún lado, da un ciclo, y la prueba unitaria cubre el caso que lo abría
—rol sin ficha— además de comprobar que ningún destino posible es `/`.

Y `loginAction` dejó de elegir destino: redirige a `/` y deja que decida la
raíz. Tenía a la mano el id y los roles, no al usuario completo, y mantener
dos copias de la misma regla es cómo vuelven estos ciclos.

### 4.15 Cobrar es apartar primero y cobrar después

El cobro en línea estaba escrito como una sola llamada: pedir el cargo y
recibir el sí o el no en la misma respuesta. Eso describe bien una pasarela
simulada y mal una de verdad.

Dos cosas no caben en esa forma. La primera es el 3-D Secure: el banco
devuelve "falta que el titular se autentique", y esa pantalla la abre el
navegador del paciente contra el banco, sin pasar por nosotros. Un servidor
esperando una respuesta no puede hacer nada por él. La segunda es que entre
cobrar y reservar hay una rendija: si el horario se ocupa en ese instante, el
dinero ya salió y hay que devolverlo, y un reembolso en México tarda días en
verse. El código decía "no te cobramos" cuando sí había cobrado.

Así que el cobro se parte en dos y cambia de primitiva. `prepare…Payment`
**autoriza**: el banco aparta el dinero sin moverlo. Si pide autenticación,
devuelve lo justo para que el navegador la resuelva. Después, la acción que
crea la cita o el pedido comprueba contra la pasarela —el folio llegó por el
navegador, y un folio no prueba nada— y **captura**. Si el lugar se perdió,
se suelta la autorización: el paciente nunca ve un cargo. Si abandona la
pantalla a medias, la autorización caduca sola en unos días.

El precio es que la pantalla hace dos llamadas en vez de una, y que hay un
estado nuevo que entender (`authorized`). A cambio, el único momento en que
existe un cargo es cuando ya existe la cita que lo justifica.

### 4.16 El número de tarjeta no entra al servidor

`addPaymentMethod` recibía el número completo, lo validaba con Luhn y guardaba
marca y últimos cuatro. Para una pasarela simulada da igual; con una real,
cada servidor por el que pasa un número de tarjeta entra en el alcance de
PCI-DSS, y eso es una auditoría anual sobre la infraestructura de la clínica.

Con Stripe el número se escribe en un formulario que sirve Stripe dentro de un
marco aparte. Nuestra página no puede leerlo —el navegador no la deja— y el
servidor recibe una referencia (`pm_…`) que solo sirve para cobrar a ese
paciente. Lo que guardamos sigue siendo marca y cuatro dígitos, pero ahora nos
los dice la pasarela.

El formulario viejo no se borró: lo usa el mock, que es con lo que corren el
desarrollo local y las pruebas. Lo que sí se hizo es cerrarlo cuando hay
pasarela real, en vez de dejarlo abierto "por si acaso". Un camino abierto se
acaba usando.

El CVV se fue con él. Se pedía para simular el rechazo —`000` rechazaba—, y
con una pasarela real no se pide: una tarjeta guardada se cobra sin él.
El rechazo de prueba se mudó a los últimos cuatro dígitos, y se eligieron los
de la tarjeta que Stripe rechaza en modo prueba, así que la misma prueba vale
contra las dos pasarelas.

### 4.17 El folio de la pasarela simulada va firmado

El mock guardaba los cobros en un `Map` del proceso. Con el cobro en dos
pasos, entre apartar y cobrar puede reiniciarse el servidor o atender el
segundo paso otro proceso, y entonces el cobro "no existe". Peor: si el
servidor se cree lo que le llega, basta inventarse un folio para agendar sin
pagar.

Ahora el folio lleva dentro el importe y el resultado, firmados con
`APP_SECRET`. No hay estado que perder y no se puede fabricar uno a mano.
Hay una prueba que lo intenta: reescribe el importe conservando la firma y
comprueba que el cobro queda rechazado.

### 4.18 Conciliar es contrastar, no sellar en bloque

La conciliación pedía al proveedor la lista de cobros liquidados, tiraba la
respuesta y marcaba como conciliado todo lo cobrado en el periodo. Con el mock
daba igual, porque no liquida nada.

Con Stripe esa lista es la única fuente de verdad sobre qué dinero llegó al
banco, y en México tarda días. Ahora solo se marca lo que la pasarela da por
liquidado; lo cobrado en mostrador —efectivo, terminal, saldo a favor— sigue
conciliándose en bloque, porque eso lo cuadra la caja, que es donde está el
dinero. Si la pasarela aún no liquida nada, Finanzas lo dice en vez de
fingir que cuadró.
