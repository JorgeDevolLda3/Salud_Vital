import "server-only";

import Stripe from "stripe";
import {
  createSignedToken,
  randomToken,
  sign,
  verifySignedToken,
} from "@/lib/crypto";

/**
 * Pasarela de pago detrás de un adaptador (spec §2, §12).
 *
 * `MockPaymentProvider` sigue siendo el predeterminado: el proyecto arranca y
 * las pruebas corren sin cuentas de terceros. Con `PAYMENT_PROVIDER=stripe` y
 * `STRIPE_SECRET_KEY` entra `StripePaymentProvider`.
 *
 * **El número de tarjeta nunca toca este servidor.** Viaja del navegador a la
 * pasarela con Stripe Elements; aquí solo entran identificadores (`pm_…`,
 * `pi_…`), la marca y los últimos cuatro dígitos.
 *
 * Los dos adaptadores implementan la misma interfaz, y esa interfaz está
 * dibujada a la medida de lo que exige un cobro real: la confirmación puede
 * quedar a medias esperando al banco. Si estuviera dibujada a la medida del
 * mock —cobrar y responder en la misma llamada— el 3-D Secure no cabría, y
 * en México lo piden cada vez más emisores.
 */

// ------------------------------------------------------------------ Unidades

/**
 * El sistema cuenta en **pesos enteros** (`priceMXN: 650` son $650) y Stripe
 * en **centavos**. La conversión vive aquí y en ningún otro sitio: es un ×100
 * que, mal puesto, cobra cien veces de más o de menos sin que nada falle.
 */
const CENTAVOS_POR_PESO = 100;

export function aCentavos(pesos: number): number {
  return Math.round(pesos * CENTAVOS_POR_PESO);
}

export function aPesos(centavos: number): number {
  return Math.round(centavos / CENTAVOS_POR_PESO);
}

// ------------------------------------------------------------------ Contratos

export type GatewayName = "mock" | "stripe";

/**
 * En qué quedó un intento de cobro.
 *
 * `requires_action` es el caso que no existía: el banco pide 3-D Secure y el
 * paciente tiene que resolverlo en su navegador. El dinero todavía no se ha
 * movido y el servidor no puede hacer nada por él hasta que vuelva.
 */
export type IntentStatus =
  | "requires_action"
  | "processing"
  /**
   * El banco apartó el dinero pero todavía no se ha cobrado. Es el estado en
   * el que queda un pago mientras se reserva el lugar: si la reserva no sale,
   * se suelta sin que al paciente le aparezca nunca un cargo, y si el
   * paciente abandona a media compra, la autorización caduca sola en unos
   * días. Cobrar primero y devolver después deja cargos huérfanos.
   */
  | "authorized"
  | "succeeded"
  | "failed";

export type CardFacts = {
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
};

export type PreparedIntent = {
  intentId: string;
  /** Lo que el navegador necesita para terminar el 3-D Secure. */
  clientSecret: string | null;
  status: IntentStatus;
  /** Qué decirle al paciente cuando el banco rechazó. */
  error?: string;
};

export type SettledIntent = {
  status: IntentStatus;
  /** En pesos, ya convertidos. */
  amount: number;
  /** El cargo, que es lo que se reembolsa. */
  providerRef: string | null;
  /**
   * Lo que se guardó al crear el cobro. El folio del intento viaja por el
   * navegador, así que quien lo reciba de vuelta tiene que poder comprobar a
   * quién pertenece: sin esto, un paciente podría colgar de su cita el cobro
   * de otro.
   */
  metadata: Record<string, string>;
  error?: string;
};

export type CardSetup = {
  setupId: string;
  clientSecret: string | null;
};

export type CardSetupResult =
  | {
      ok: true;
      methodRef: string;
      /** A qué cliente quedó colgada, para comprobar que es el del paciente. */
      customerRef: string | null;
      card: CardFacts;
    }
  | { ok: false; error: string };

export interface PaymentProvider {
  readonly name: GatewayName;

  /**
   * Identificador del paciente en la pasarela, que se guarda en
   * `Patient.gatewayCustomerRef`. Sin él no hay tarjetas guardadas: una
   * tarjeta vive colgada de un cliente, no suelta.
   */
  ensureCustomer(input: {
    ref: string | null;
    email: string;
    name: string;
    folio: string;
  }): Promise<string | null>;

  /** Empieza el alta de una tarjeta, sin cobrar nada. */
  prepareCardSetup(customerRef: string | null): Promise<CardSetup>;

  /** Comprueba el alta y dice qué tarjeta quedó guardada. */
  confirmCardSetup(setupId: string): Promise<CardSetupResult>;

  /** Deja de tener la tarjeta guardada en la pasarela. */
  detachCard(methodRef: string): Promise<void>;

  createIntent(input: {
    /** En pesos. */
    amount: number;
    description: string;
    customerRef: string | null;
    methodRef: string | null;
    metadata?: Record<string, string>;
  }): Promise<PreparedIntent>;

  retrieveIntent(intentId: string): Promise<SettledIntent>;

  /** Cobra de verdad lo que estaba autorizado. */
  captureIntent(intentId: string): Promise<SettledIntent>;

  /** Suelta una autorización que ya no se va a cobrar. */
  cancelIntent(intentId: string): Promise<void>;

  /** `amount` en pesos. */
  refund(providerRef: string, amount: number): Promise<{ ok: boolean }>;

  /**
   * Cargos que el proveedor da por liquidados en el periodo, para la
   * conciliación de Finanzas (spec §9.2).
   */
  listSettled(from: Date, to: Date): Promise<string[]>;
}

// ---------------------------------------------------------------------- Mock

/**
 * La tarjeta de prueba que siempre rechaza, en los dos adaptadores.
 *
 * Antes el camino de error se recorría escribiendo `000` en el CVV. Con una
 * pasarela de verdad no hay CVV que escribir —la tarjeta guardada se cobra
 * sin pedirlo—, así que el disparador se mudó a los últimos cuatro dígitos, y
 * se eligieron los de la tarjeta que Stripe rechaza en su modo de prueba
 * (4000 0000 0000 0002). Así la misma prueba sirve contra el mock y contra
 * Stripe sin cambiar una línea.
 */
export const LAST4_RECHAZADA = "0002";

const RECHAZO = "Tu banco rechazó la tarjeta. Intenta con otra forma de pago.";

/** Lo que el mock guarda dentro del folio del cobro, firmado. */
type MockIntent = {
  ok: boolean;
  amount: number;
  metadata: Record<string, string>;
};

const MOCK_SCOPE = "pago-simulado";
const MOCK_TTL = 30 * 60_000;

class MockPaymentProvider implements PaymentProvider {
  readonly name = "mock" as const;

  async ensureCustomer({ ref, folio }: { ref: string | null; folio: string }) {
    return ref ?? `cus_mock_${folio.toLowerCase()}`;
  }

  async prepareCardSetup() {
    return { setupId: `seti_mock_${randomToken(8)}`, clientSecret: null };
  }

  async confirmCardSetup(): Promise<CardSetupResult> {
    return {
      ok: false,
      error: "El alta de tarjetas necesita una pasarela configurada.",
    };
  }

  async detachCard() {}

  async createIntent({
    amount,
    methodRef,
    metadata,
  }: {
    amount: number;
    methodRef: string | null;
    metadata?: Record<string, string>;
  }): Promise<PreparedIntent> {
    // Latencia simulada, para que se vea el "Procesando pago…".
    await new Promise((r) => setTimeout(r, 650));

    const rechazada = methodRef?.endsWith(`_${LAST4_RECHAZADA}`) ?? false;
    const cuerpo: MockIntent = {
      ok: !rechazada,
      amount,
      metadata: metadata ?? {},
    };

    /*
     * El folio lleva dentro el resultado, firmado, en lugar de apuntar a algo
     * guardado en memoria. Así un reinicio del servidor —o un segundo proceso,
     * que es como corre en producción— no deja cobros que ya no se pueden
     * consultar, y nadie puede fabricarse un cobro aprobado a mano.
     */
    const id = `pi_mock_${createSignedToken(
      Buffer.from(JSON.stringify(cuerpo)).toString("base64url"),
      MOCK_TTL,
      MOCK_SCOPE,
    )}`;

    return rechazada
      ? { intentId: id, clientSecret: null, status: "failed", error: RECHAZO }
      : { intentId: id, clientSecret: null, status: "authorized" };
  }

  async retrieveIntent(intentId: string): Promise<SettledIntent> {
    const perdido: SettledIntent = {
      status: "failed",
      amount: 0,
      providerRef: null,
      metadata: {},
      error: "No encontramos ese cobro.",
    };

    if (!intentId.startsWith("pi_mock_")) return perdido;
    const token = verifySignedToken(intentId.slice("pi_mock_".length), MOCK_SCOPE);
    if (!token.ok) return perdido;

    let cuerpo: MockIntent;
    try {
      cuerpo = JSON.parse(Buffer.from(token.payload, "base64url").toString());
    } catch {
      return perdido;
    }

    return {
      status: cuerpo.ok ? "authorized" : "failed",
      amount: cuerpo.amount,
      // Derivado del folio, no al azar: consultar dos veces el mismo cobro
      // tiene que dar el mismo cargo, o un reembolso apuntaría a la nada.
      providerRef: cuerpo.ok
        ? `ch_mock_${sign(token.payload, MOCK_SCOPE).slice(0, 16)}`
        : null,
      metadata: cuerpo.metadata,
      error: cuerpo.ok ? undefined : RECHAZO,
    };
  }

  async captureIntent(intentId: string): Promise<SettledIntent> {
    const autorizado = await this.retrieveIntent(intentId);
    return autorizado.status === "authorized"
      ? { ...autorizado, status: "succeeded" }
      : autorizado;
  }

  async cancelIntent() {}

  async refund() {
    return { ok: true };
  }

  async listSettled() {
    // El mock da por conciliado todo lo que cobró.
    return [];
  }
}

// -------------------------------------------------------------------- Stripe

/**
 * Mensajes del banco, en español y sin jerga.
 *
 * Stripe devuelve `decline_code` en inglés y pensado para quien programa. Lo
 * que el paciente necesita saber es si puede hacer algo al respecto.
 */
function mensajeDeRechazo(
  error?: { decline_code?: string | null } | null,
): string {
  switch (error?.decline_code) {
    case "insufficient_funds":
      return "Tu tarjeta no tiene fondos suficientes. Intenta con otra.";
    case "expired_card":
      return "La tarjeta ya venció. Guarda una vigente desde tu perfil.";
    case "incorrect_cvc":
      return "El código de seguridad no coincide. Revísalo e intenta de nuevo.";
    case "lost_card":
    case "stolen_card":
    case "pickup_card":
      return "Tu banco no autorizó esta tarjeta. Comunícate con él o usa otra.";
    default:
      return RECHAZO;
  }
}

function traducirEstado(
  estado: Stripe.PaymentIntent.Status | Stripe.SetupIntent.Status,
): IntentStatus {
  switch (estado) {
    case "succeeded":
      return "succeeded";
    case "processing":
      return "processing";
    case "requires_capture":
      return "authorized";
    case "requires_action":
    case "requires_confirmation":
      return "requires_action";
    default:
      // requires_payment_method y canceled: el cobro no salió.
      return "failed";
  }
}

class StripePaymentProvider implements PaymentProvider {
  readonly name = "stripe" as const;

  constructor(private readonly stripe: Stripe) {}

  async ensureCustomer({
    ref,
    email,
    name,
    folio,
  }: {
    ref: string | null;
    email: string;
    name: string;
    folio: string;
  }): Promise<string | null> {
    if (ref) {
      /*
       * Un cliente borrado en el dashboard deja la referencia apuntando a
       * nada, y a partir de ahí todo cobro de ese paciente falla. Se
       * comprueba y, si no está, se crea otro.
       */
      try {
        const existente = await this.stripe.customers.retrieve(ref);
        if (!existente.deleted) return ref;
      } catch {
        // Cae al alta de abajo.
      }
    }

    const creado = await this.stripe.customers.create({
      email,
      name,
      metadata: { folio },
    });
    return creado.id;
  }

  async prepareCardSetup(customerRef: string | null): Promise<CardSetup> {
    const setup = await this.stripe.setupIntents.create({
      customer: customerRef ?? undefined,
      /*
       * `off_session` porque la tarjeta se guarda para cobrarla después, en
       * otra sesión. Es lo que hace que el banco pida la autenticación ahora
       * —cuando el paciente está delante— y no el día del cobro.
       */
      usage: "off_session",
      allowed_payment_method_types: ["card"],
    });
    return { setupId: setup.id, clientSecret: setup.client_secret };
  }

  async confirmCardSetup(setupId: string): Promise<CardSetupResult> {
    const setup = await this.stripe.setupIntents.retrieve(setupId, {
      expand: ["payment_method"],
    });

    if (setup.status !== "succeeded") {
      return { ok: false, error: "No pudimos guardar la tarjeta." };
    }

    const metodo = setup.payment_method;
    if (!metodo || typeof metodo === "string" || !metodo.card) {
      return { ok: false, error: "No pudimos leer los datos de la tarjeta." };
    }

    return {
      ok: true,
      methodRef: metodo.id,
      customerRef:
        typeof setup.customer === "string"
          ? setup.customer
          : (setup.customer?.id ?? null),
      card: {
        brand: (metodo.card.brand ?? "card").toUpperCase(),
        last4: metodo.card.last4 ?? "0000",
        expMonth: metodo.card.exp_month ?? 1,
        expYear: metodo.card.exp_year ?? 1970,
      },
    };
  }

  async detachCard(methodRef: string): Promise<void> {
    try {
      await this.stripe.paymentMethods.detach(methodRef);
    } catch {
      // Si ya no estaba, el resultado es el que queríamos.
    }
  }

  async createIntent({
    amount,
    description,
    customerRef,
    methodRef,
    metadata,
  }: {
    amount: number;
    description: string;
    customerRef: string | null;
    methodRef: string | null;
    metadata?: Record<string, string>;
  }): Promise<PreparedIntent> {
    try {
      const intent = await this.stripe.paymentIntents.create({
        amount: aCentavos(amount),
        currency: "mxn",
        description,
        customer: customerRef ?? undefined,
        payment_method: methodRef ?? undefined,
        /*
         * Se confirma aquí mismo cuando ya hay tarjeta elegida: el camino
         * feliz se resuelve en una sola ida y vuelta y el paciente no ve
         * ningún paso extra. Solo cuando el banco pide 3-D Secure entra el
         * navegador, con `clientSecret`.
         */
        confirm: methodRef !== null,
        off_session: false,
        /*
         * Autorizar ahora y cobrar al reservar. Stripe suelta sola una
         * autorización que nadie cobra (siete días en tarjeta), así que una
         * compra abandonada a media pantalla no deja dinero retenido para
         * siempre ni obliga a nadie a perseguir un reembolso.
         */
        capture_method: "manual",
        /*
         * Solo tarjeta, a propósito. OXXO y SPEI no admiten apartar y cobrar
         * después, así que entrarían por un camino distinto al de arriba; el
         * día que se activen, serán su propia decisión y su propio código, no
         * una lista que creció sola.
         */
        allowed_payment_method_types: ["card"],
        metadata: metadata ?? {},
      });

      return {
        intentId: intent.id,
        clientSecret: intent.client_secret,
        status: traducirEstado(intent.status),
        error:
          intent.status === "requires_payment_method"
            ? mensajeDeRechazo(intent.last_payment_error)
            : undefined,
      };
    } catch (error) {
      /*
       * Una tarjeta rechazada llega como excepción, no como respuesta. Es
       * un resultado del negocio y no una avería, así que se devuelve como
       * tal: el paciente tiene que poder elegir otra forma de pago.
       */
      if (error instanceof Stripe.errors.StripeCardError) {
        return {
          intentId: error.payment_intent?.id ?? "",
          clientSecret: null,
          status: "failed",
          error: mensajeDeRechazo(error.raw as { decline_code?: string | null }),
        };
      }

      /*
       * Tarjetas que quedaron guardadas con la pasarela simulada: el token
       * no existe en Stripe y el cobro revienta. Le pasa a cualquier
       * expediente anterior al cambio de pasarela, así que se le dice al
       * paciente qué hacer en vez de dejarle un error de sistema.
       */
      if (
        error instanceof Stripe.errors.StripeInvalidRequestError &&
        error.code === "resource_missing" &&
        error.param === "payment_method"
      ) {
        return {
          intentId: "",
          clientSecret: null,
          status: "failed",
          error:
            "Esa tarjeta ya no es válida. Quítala desde tu perfil y guárdala de nuevo.",
        };
      }

      throw error;
    }
  }

  async retrieveIntent(intentId: string): Promise<SettledIntent> {
    const intent = await this.stripe.paymentIntents.retrieve(intentId, {
      expand: ["latest_charge"],
    });

    const cargo = intent.latest_charge;
    const providerRef =
      cargo && typeof cargo !== "string" ? cargo.id : (cargo ?? null);

    return {
      status: traducirEstado(intent.status),
      amount: aPesos(intent.amount),
      providerRef,
      metadata: intent.metadata ?? {},
      error:
        intent.status === "requires_payment_method"
          ? mensajeDeRechazo(intent.last_payment_error)
          : undefined,
    };
  }

  async captureIntent(intentId: string): Promise<SettledIntent> {
    try {
      await this.stripe.paymentIntents.capture(intentId);
    } catch (error) {
      if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) throw error;
      // Ya estaba cobrado, o ya no se puede: lo dice el estado de abajo.
    }
    return this.retrieveIntent(intentId);
  }

  async cancelIntent(intentId: string): Promise<void> {
    try {
      await this.stripe.paymentIntents.cancel(intentId);
    } catch {
      // Si ya no se podía cancelar, caducará sola.
    }
  }

  async refund(providerRef: string, amount: number): Promise<{ ok: boolean }> {
    try {
      const reembolso = await this.stripe.refunds.create({
        charge: providerRef,
        amount: aCentavos(amount),
      });
      return { ok: reembolso.status !== "failed" };
    } catch {
      return { ok: false };
    }
  }

  async listSettled(from: Date, to: Date): Promise<string[]> {
    const liquidados: string[] = [];

    /*
     * Conciliado no es lo mismo que cobrado: en México el dinero tarda días
     * en quedar disponible en el saldo. La API filtra por fecha del
     * movimiento, así que el "ya está disponible" se mira aquí, en `status`,
     * y lo que siga pendiente se volverá a mirar en el siguiente corte.
     */
    const movimientos = this.stripe.balanceTransactions.list({
      type: "charge",
      created: {
        gte: Math.floor(from.getTime() / 1000),
        lte: Math.floor(to.getTime() / 1000),
      },
      limit: 100,
    });

    for await (const movimiento of movimientos) {
      if (movimiento.status !== "available") continue;
      const fuente = movimiento.source;
      const id = typeof fuente === "string" ? fuente : fuente?.id;
      if (id) liquidados.push(id);
    }

    return liquidados;
  }
}

// ------------------------------------------------------------------ Selección

let provider: PaymentProvider | null = null;
let cliente: Stripe | null = null;

/** El cliente de Stripe, o `null` si no está configurado. */
export function stripeClient(): Stripe | null {
  if (cliente) return cliente;
  const key = process.env.STRIPE_SECRET_KEY;
  if (process.env.PAYMENT_PROVIDER !== "stripe" || !key) return null;
  cliente = new Stripe(key);
  return cliente;
}

export function paymentProvider(): PaymentProvider {
  if (provider) return provider;

  const stripe = stripeClient();
  if (process.env.PAYMENT_PROVIDER === "stripe" && !stripe) {
    /*
     * Configurado a medias: se avisa y se sigue con el mock en lugar de
     * tumbar el arranque. Un cobro con el mock se nota al instante —no
     * aparece en Stripe—, mientras que una app que no levanta deja sin
     * agenda a toda la clínica.
     */
    console.warn(
      "[pagos] PAYMENT_PROVIDER=stripe pero falta STRIPE_SECRET_KEY; usando mock.",
    );
  }

  provider = stripe ? new StripePaymentProvider(stripe) : new MockPaymentProvider();
  return provider;
}

/**
 * Lo que el navegador necesita saber de la pasarela.
 *
 * Viaja dentro de los datos de cada pantalla en vez de por una variable
 * `NEXT_PUBLIC_`: así el cliente y el servidor no pueden discrepar sobre qué
 * pasarela está activa, que es la clase de desacuerdo que acaba cobrando de
 * verdad en una pantalla que cree estar simulando.
 */
export function gatewayConfig(): {
  provider: GatewayName;
  publishableKey: string | null;
} {
  return {
    provider: paymentProvider().name,
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY ?? null,
  };
}
