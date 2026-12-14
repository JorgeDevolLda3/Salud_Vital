/**
 * Comprueba que las llaves de Stripe sirven, sin cobrar nada.
 *
 * Existe porque entre "pegué las llaves" y "el paciente puede pagar" hay
 * media docena de cosas que pueden estar mal —llave de otra cuenta, modo
 * activo mezclado con modo prueba, moneda que no es MXN— y todas se
 * manifiestan igual: un cobro que falla en la pantalla del paciente. Esto las
 * separa antes de llegar ahí.
 *
 *   npm run stripe:check
 *
 * Lo que hace: pide una autorización de $10 MXN —el mínimo que acepta Stripe
 * en pesos— con una tarjeta de prueba, y la suelta enseguida. Nunca se cobra.
 */

import Stripe from "stripe";

const ok = (texto) => console.info(`  ✔ ${texto}`);
const aviso = (texto) => console.warn(`  ⚠ ${texto}`);

function salirCon(mensaje, ayuda) {
  console.error(`\n✖ ${mensaje}\n`);
  if (ayuda) console.error(`  ${ayuda}\n`);
  process.exit(1);
}

const secreta = process.env.STRIPE_SECRET_KEY?.trim();
const publicable = process.env.STRIPE_PUBLISHABLE_KEY?.trim();
const webhook = process.env.STRIPE_WEBHOOK_SECRET?.trim();

console.info("\nComprobando la configuración de Stripe…\n");

if (!secreta) {
  salirCon(
    "Falta STRIPE_SECRET_KEY.",
    "Cópiala del panel de Stripe → Claves de API y pégala en .env",
  );
}

/*
 * Freno de mano: con una llave de producción esto movería dinero de verdad.
 * El guion existe para comprobar la instalación, no para estrenarla cobrando.
 */
if (secreta.startsWith("sk_live_")) {
  salirCon(
    "STRIPE_SECRET_KEY es de modo activo (sk_live_).",
    "Esta comprobación solo corre en modo prueba, para no generar cargos reales.",
  );
}

if (!secreta.startsWith("sk_test_")) {
  salirCon(
    "STRIPE_SECRET_KEY no tiene la forma de una llave secreta.",
    "Debe empezar con sk_test_. La publicable (pk_) no sirve aquí.",
  );
}

const stripe = new Stripe(secreta);

// ------------------------------------------------------------- 1. La cuenta

let cuenta;
try {
  cuenta = await stripe.accounts.retrieve();
} catch (error) {
  salirCon(
    "Stripe no acepta esa llave secreta.",
    error instanceof Error ? error.message : "",
  );
}

ok(`Cuenta: ${cuenta.id}`);
ok(`País: ${cuenta.country ?? "sin definir"}`);
ok(`Moneda: ${(cuenta.default_currency ?? "sin definir").toUpperCase()}`);

if (cuenta.default_currency && cuenta.default_currency !== "mxn") {
  aviso(
    `La cuenta liquida en ${cuenta.default_currency.toUpperCase()} y los cobros van en MXN. ` +
      "Stripe convertirá, con su comisión de cambio.",
  );
}

if (!cuenta.charges_enabled) {
  aviso(
    "La cuenta todavía no está activada para cobros reales. " +
      "El modo prueba funciona; para cobrar de verdad falta completar los datos de la empresa en Stripe.",
  );
}

// -------------------------------------------------- 2. La llave publicable

if (!publicable) {
  aviso("Falta STRIPE_PUBLISHABLE_KEY: el paciente no podrá escribir su tarjeta.");
} else if (!publicable.startsWith("pk_test_")) {
  aviso(
    publicable.startsWith("pk_live_")
      ? "STRIPE_PUBLISHABLE_KEY es de modo activo y la secreta de prueba: no casan."
      : "STRIPE_PUBLISHABLE_KEY no tiene la forma de una llave publicable.",
  );
} else if (!publicable.includes(cuenta.id.replace("acct_", ""))) {
  aviso("La llave publicable parece ser de otra cuenta distinta a la secreta.");
} else {
  ok("La llave publicable es de esta misma cuenta y del mismo modo.");
}

// ------------------------------------------------------------ 3. El webhook

if (!webhook) {
  aviso(
    "Falta STRIPE_WEBHOOK_SECRET: no nos enteraremos de los reembolsos hechos desde el panel de Stripe.",
  );
} else if (!webhook.startsWith("whsec_")) {
  aviso("STRIPE_WEBHOOK_SECRET no tiene la forma esperada (whsec_…).");
} else {
  ok("Secreto de webhook presente.");
}

// --------------------------------------------- 4. Un cobro de verdad, suelto

console.info("\n  Probando una autorización de $10 MXN…");

let intent;
try {
  intent = await stripe.paymentIntents.create({
    amount: 1000,
    currency: "mxn",
    description: "Comprobación de configuración · Salud Vital",
    // Tarjeta de prueba de Stripe: no existe fuera del modo prueba.
    payment_method: "pm_card_visa",
    confirm: true,
    capture_method: "manual",
    allowed_payment_method_types: ["card"],
  });
} catch (error) {
  salirCon(
    "La autorización falló.",
    error instanceof Error ? error.message : "",
  );
}

if (intent.status !== "requires_capture") {
  salirCon(
    `La autorización quedó en "${intent.status}" y se esperaba "requires_capture".`,
    "Revisa en el panel de Stripe que el método de pago Tarjetas esté habilitado.",
  );
}

ok("Autorización concedida (el dinero quedó apartado, sin cobrar).");

await stripe.paymentIntents.cancel(intent.id);
ok("Autorización soltada: no queda ningún cargo.");

console.info("\n✔ Stripe está listo. Ya puedes pagar desde la app.\n");
