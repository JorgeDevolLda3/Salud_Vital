"use client";

import { loadStripe, type Stripe } from "@stripe/stripe-js";

import type { PreparedPayment } from "@/server/types";

/**
 * Stripe del lado del navegador.
 *
 * Aquí vive la mitad del cobro que el servidor no puede hacer: cuando el
 * banco pide 3-D Secure, la pantalla de autenticación la abre el navegador
 * del paciente contra el banco, sin pasar por nosotros.
 */

export type GatewayConfig = {
  provider: "mock" | "stripe";
  publishableKey: string | null;
};

let cargando: Promise<Stripe | null> | null = null;

/** El script de Stripe se descarga una vez por pestaña, no por componente. */
export function stripeBrowser(publishableKey: string): Promise<Stripe | null> {
  cargando ??= loadStripe(publishableKey);
  return cargando;
}

export type PagoResuelto =
  | { ok: true; paymentIntentId: string }
  | { ok: false; error: string };

/**
 * Lleva un cobro recién apartado hasta quedar autorizado, pasando por el
 * banco si hace falta.
 *
 * Con la pasarela simulada no hay nada que resolver y devuelve el folio tal
 * cual, para que las pantallas no tengan que distinguir entre una pasarela y
 * la otra.
 */
export async function resolverPago(
  preparado: PreparedPayment,
  gateway: GatewayConfig,
): Promise<PagoResuelto> {
  if (!preparado.ok) return { ok: false, error: preparado.error };
  if (preparado.status === "authorized") {
    return { ok: true, paymentIntentId: preparado.paymentIntentId };
  }

  if (!gateway.publishableKey) {
    return { ok: false, error: "La pasarela de pago no está configurada." };
  }

  const stripe = await stripeBrowser(gateway.publishableKey);
  if (!stripe) {
    return { ok: false, error: "No pudimos abrir la pasarela de pago." };
  }

  const { error, paymentIntent } = await stripe.handleNextAction({
    clientSecret: preparado.clientSecret,
  });

  if (error) {
    return {
      ok: false,
      error: error.message ?? "No se pudo verificar el pago con tu banco.",
    };
  }

  /*
   * `requires_capture` es que el banco apartó el dinero y falta cobrarlo, que
   * es exactamente donde queremos quedarnos hasta que la reserva salga bien.
   */
  if (paymentIntent?.status !== "requires_capture") {
    return { ok: false, error: "Tu banco no autorizó el pago." };
  }

  return { ok: true, paymentIntentId: preparado.paymentIntentId };
}
