import { NextRequest } from "next/server";

import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { aPesos, stripeClient } from "@/lib/payments";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Avisos de Stripe (spec §12).
 *
 * Existe porque el navegador no es un canal de confianza para enterarse de
 * nada: la pestaña se cierra, el teléfono pierde señal y el 3-D Secure puede
 * terminar minutos después. Lo que el banco decida acaba llegando aquí, firmado.
 *
 * Es la red de seguridad, no el camino principal: el cobro de una cita se
 * confirma en la misma acción que la reserva. Aquí se recogen los finales que
 * ocurren sin nadie delante —un reembolso hecho desde el panel de Stripe, un
 * cargo que se completó cuando el paciente ya había cerrado la app— para que
 * Finanzas no termine contando una cosa y el banco otra.
 *
 * Configurar en Stripe → Webhooks:
 *   POST https://<dominio>/api/pagos/stripe
 *   Eventos: payment_intent.succeeded, payment_intent.payment_failed,
 *            charge.refunded
 * y copiar el secreto de firma a `STRIPE_WEBHOOK_SECRET`.
 */

export async function POST(request: NextRequest) {
  const stripe = stripeClient();
  const secret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!stripe || !secret) {
    // Sin pasarela configurada no hay nada que escuchar.
    return Response.json({ error: "No disponible." }, { status: 404 });
  }

  const firma = request.headers.get("stripe-signature");
  if (!firma) {
    return Response.json({ error: "Falta la firma." }, { status: 400 });
  }

  /*
   * El cuerpo se lee en crudo: la firma se calcula sobre los bytes exactos
   * que mandó Stripe, así que volver a serializar el JSON la invalidaría.
   */
  const crudo = await request.text();

  let evento;
  try {
    evento = await stripe.webhooks.constructEventAsync(crudo, firma, secret);
  } catch {
    // Firma que no cuadra: o no es de Stripe, o alguien lo está intentando.
    return Response.json({ error: "Firma inválida." }, { status: 400 });
  }

  switch (evento.type) {
    case "payment_intent.succeeded": {
      const intent = evento.data.object;
      const cargo =
        typeof intent.latest_charge === "string"
          ? intent.latest_charge
          : (intent.latest_charge?.id ?? null);
      if (!cargo) break;

      /*
       * Si la respuesta del cobro se perdió de camino al navegador, el
       * movimiento pudo quedarse en PENDING con el dinero ya cobrado.
       * `updateMany` no falla cuando no encuentra nada, que es el caso
       * normal: casi siempre la acción ya lo dejó en PAID.
       */
      await prisma.payment.updateMany({
        where: { providerRef: cargo, status: "PENDING" },
        data: { status: "PAID", paidAt: new Date() },
      });
      break;
    }

    case "charge.refunded": {
      const cargo = evento.data.object;
      /*
       * Un reembolso puede salir del panel de Stripe, sin pasar por la app.
       * Si no se recogiera aquí, el corte de caja seguiría contando ese
       * dinero como ingreso.
       */
      const afectados = await prisma.payment.updateMany({
        where: { providerRef: cargo.id, status: "PAID" },
        data: { status: "REFUNDED" },
      });

      if (afectados.count > 0) {
        await audit({
          actorId: null,
          action: "PAYMENT_REFUNDED",
          entityType: "Payment",
          detail: {
            origen: "stripe",
            cargo: cargo.id,
            amount: aPesos(cargo.amount_refunded),
          },
        });
      }
      break;
    }

    case "payment_intent.payment_failed": {
      const intent = evento.data.object;
      console.warn(
        "[pagos] cobro rechazado",
        intent.id,
        intent.last_payment_error?.decline_code ?? "sin código",
      );
      break;
    }

    default:
      // Los demás eventos se aceptan sin hacer nada: Stripe deja de
      // reintentar en cuanto recibe un 200.
      break;
  }

  return Response.json({ recibido: true });
}
