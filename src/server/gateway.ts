import "server-only";

import { prisma } from "@/lib/db";
import { paymentProvider } from "@/lib/payments";

/**
 * Puente entre el expediente y la pasarela de pago.
 *
 * Vive aquí, y no en `lib/payments.ts`, para que el adaptador no sepa nada de
 * la base de datos: así se puede probar con un doble y cambiar de proveedor
 * sin tocar consultas.
 */

/**
 * Devuelve el cliente del paciente en la pasarela, creándolo la primera vez.
 *
 * Es idempotente a propósito: se llama antes de guardar una tarjeta y antes de
 * cada cobro, y en ambos casos el resultado tiene que ser el mismo cliente, o
 * las tarjetas guardadas dejarían de verse.
 */
export async function ensureGatewayCustomer(
  patientId: string,
): Promise<string | null> {
  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    select: {
      folio: true,
      gatewayCustomerRef: true,
      user: { select: { email: true, name: true } },
    },
  });
  if (!patient) return null;

  const ref = await paymentProvider().ensureCustomer({
    ref: patient.gatewayCustomerRef,
    email: patient.user.email,
    name: patient.user.name,
    folio: patient.folio,
  });

  if (ref && ref !== patient.gatewayCustomerRef) {
    await prisma.patient.update({
      where: { id: patientId },
      data: { gatewayCustomerRef: ref },
    });
  }

  return ref;
}
