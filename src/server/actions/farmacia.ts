"use server";

import { revalidatePath } from "next/cache";
import { randomBytes } from "node:crypto";
import { z } from "zod";

import { prisma } from "@/lib/db";
import { requirePatient, requireUser, type SessionUser } from "@/lib/auth";
import { actorOf } from "@/lib/access";
import { audit } from "@/lib/audit";
import { publishAll, type EventChannel } from "@/lib/events";
import { notifyPatient } from "@/lib/notify";
import { paymentProvider } from "@/lib/payments";
import { ensureGatewayCustomer } from "@/server/gateway";
import { can } from "@/lib/permissions";
import { getSettings } from "@/server/queries/settings";
import { money } from "@/lib/format";
import { verifySignedToken } from "@/lib/crypto";
import {
  FULFILLMENTS,
  PHARMACY_ORDER_STATUS_LABEL,
  PRODUCT_CATEGORIES,
  URGENCIES,
  type Fulfillment,
  type PharmacyOrderStatus,
} from "@/lib/enums";
import { nextOrderStatus } from "@/lib/pharmacy-order";
import {
  deliveryWindows,
  getCart,
  type CartLineDTO,
  type OrderLine,
} from "@/server/queries/farmacia";
import { fail, type ActionResult, type PreparedPayment } from "@/server/types";

/**
 * Acciones de Farmacia (spec §6.3, §6.4, §7.9, §9.6).
 *
 * Las del paciente exigen `requirePatient()` y comprueban que cada cosa que
 * tocan sea suya. Las del panel verifican el rol contra el área `farmacia`.
 *
 * Dos reglas se aplican **solo en el servidor**, porque el cliente no decide:
 * que un producto con "Requiere receta" exija una receta vigente del propio
 * paciente (spec §6.4), y que la cola de pedidos avance una etapa a la vez.
 */

// ------------------------------------------------------------ Autorización

async function requirePharmacyWrite(): Promise<SessionUser | { error: string }> {
  const user = await requireUser();
  const allowed = can(actorOf(user), "admin:write", {
    type: "admin",
    area: "farmacia",
  }).allowed;
  if (!allowed) {
    return {
      error: "Solo el personal de farmacia puede responder y mover pedidos.",
    };
  }
  return user;
}

function isDenied(value: unknown): value is { error: string } {
  return typeof value === "object" && value !== null && "error" in value;
}

/** Refresca el mostrador y la pantalla del paciente tras cada cambio. */
function revalidatePharmacy() {
  revalidatePath("/admin/farmacia");
  revalidatePath("/app/farmacia");
  revalidatePath("/app");
}

// ------------------------------------------------------- Carrito (§7.9)

const idSchema = z.string().min(1);

/**
 * Agrega al carrito o suma a la línea que ya existía.
 *
 * Aquí no se bloquea por "Requiere receta": el catálogo deja agregarlo y es el
 * pago quien exige la receta, que es donde la spec pide ofrecer adjuntarla.
 */
export async function addToCart(input: {
  productId: string;
  qty?: number;
}): Promise<ActionResult<{ cart: CartLineDTO[] }>> {
  const { patientId } = await requirePatient();

  const parsed = z
    .object({ productId: idSchema, qty: z.number().int().min(1).max(20).default(1) })
    .safeParse(input);
  if (!parsed.success) return fail("No pudimos agregar ese producto.");

  const product = await prisma.product.findFirst({
    where: { id: parsed.data.productId, active: true },
  });
  if (!product) return fail("Ese producto ya no está disponible.");
  if (product.stock <= 0) {
    return fail("Ese producto está sin existencia. Pídelo como solicitud especial.");
  }

  const existing = await prisma.cartItem.findFirst({
    where: { patientId, productId: product.id },
  });
  const wanted = (existing?.qty ?? 0) + parsed.data.qty;

  if (wanted > product.stock) {
    return fail(
      `Solo quedan ${product.stock} de ${product.name} en existencia.`,
    );
  }

  if (existing) {
    await prisma.cartItem.update({
      where: { id: existing.id },
      data: { qty: wanted },
    });
  } else {
    await prisma.cartItem.create({
      data: { patientId, productId: product.id, qty: parsed.data.qty },
    });
  }

  revalidatePath("/app/farmacia");
  return { ok: true, cart: await getCart(patientId) };
}

/** Contador −/n/+ del catálogo y del pedido; 0 quita la línea (spec §7.9). */
export async function setCartQty(input: {
  cartItemId: string;
  qty: number;
}): Promise<ActionResult<{ cart: CartLineDTO[] }>> {
  const { patientId } = await requirePatient();

  const parsed = z
    .object({ cartItemId: idSchema, qty: z.number().int().min(0).max(20) })
    .safeParse(input);
  if (!parsed.success) return fail("No pudimos cambiar la cantidad.");

  const item = await prisma.cartItem.findFirst({
    where: { id: parsed.data.cartItemId, patientId },
    include: { product: true },
  });
  if (!item) return fail("Esa línea ya no está en tu carrito.");

  if (parsed.data.qty === 0) {
    await prisma.cartItem.delete({ where: { id: item.id } });
  } else {
    if (item.product && parsed.data.qty > item.product.stock) {
      return fail(
        `Solo quedan ${item.product.stock} de ${item.product.name} en existencia.`,
      );
    }
    await prisma.cartItem.update({
      where: { id: item.id },
      data: { qty: parsed.data.qty },
    });
  }

  revalidatePath("/app/farmacia");
  return { ok: true, cart: await getCart(patientId) };
}

/**
 * "Surtir en farmacia" desde una receta vigente (spec §7.8): agrega al carrito
 * los productos del catálogo que corresponden a sus medicamentos.
 *
 * El cruce es por nombre porque la receta guarda el medicamento como texto
 * libre; lo que no encuentra se devuelve para decírselo al paciente en vez de
 * dejarlo creer que ya está todo en el carrito.
 */
export async function fillFromPrescription(
  prescriptionId: string,
): Promise<ActionResult<{ added: number; missing: string[]; cart: CartLineDTO[] }>> {
  const { patientId } = await requirePatient();
  if (!idSchema.safeParse(prescriptionId).success) {
    return fail("No encontramos esa receta.");
  }

  const prescription = await prisma.prescription.findFirst({
    where: {
      id: prescriptionId,
      record: { patientId },
      validUntil: { gte: new Date() },
    },
  });
  if (!prescription) {
    return fail("Esa receta no es tuya o ya venció.");
  }

  let drugs: string[] = [];
  try {
    const parsed = JSON.parse(prescription.items);
    if (Array.isArray(parsed)) {
      drugs = parsed
        .map((item: { drug?: string }) => item.drug ?? "")
        .filter(Boolean);
    }
  } catch {
    drugs = [];
  }

  const products = await prisma.product.findMany({ where: { active: true } });

  const missing: string[] = [];
  let added = 0;

  for (const drug of drugs) {
    const normalized = drug.toLowerCase();
    const match = products.find(
      (product) =>
        normalized.includes(product.name.toLowerCase()) ||
        product.name.toLowerCase().includes(normalized.split(" ")[0] ?? ""),
    );

    if (!match || match.stock <= 0) {
      missing.push(drug);
      continue;
    }

    const existing = await prisma.cartItem.findFirst({
      where: { patientId, productId: match.id },
    });
    if (existing) continue; // Ya estaba: no lo duplicamos.

    await prisma.cartItem.create({
      data: { patientId, productId: match.id, qty: 1 },
    });
    added += 1;
  }

  revalidatePath("/app/farmacia");
  return { ok: true, added, missing, cart: await getCart(patientId) };
}

// ------------------------------------------- Solicitud especial (§6.3)

const specialRequestSchema = z.object({
  description: z
    .string()
    .trim()
    .min(4, "Escribe el medicamento y su presentación")
    .max(140),
  qty: z.number().int().min(1).max(20).default(1),
  urgency: z.enum(URGENCIES),
  prescriptionDocId: z.string().nullish(),
});

export type SpecialRequestInput = z.input<typeof specialRequestSchema>;

export async function sendSpecialRequest(
  input: SpecialRequestInput,
): Promise<ActionResult<{ requestId: string }>> {
  const { patientId } = await requirePatient();

  const parsed = specialRequestSchema.safeParse(input);
  if (!parsed.success) {
    return fail(parsed.error.issues[0]?.message ?? "Revisa los datos de la solicitud.");
  }

  // La receta adjunta tiene que ser del propio paciente y estar vigente: es lo
  // único clínico que farmacia llegará a ver (spec §4.2 regla 7).
  let prescriptionDocId: string | null = null;
  if (parsed.data.prescriptionDocId) {
    const prescription = await prisma.prescription.findFirst({
      where: {
        id: parsed.data.prescriptionDocId,
        record: { patientId },
        validUntil: { gte: new Date() },
      },
      select: { id: true },
    });
    if (!prescription) return fail("Esa receta no es tuya o ya venció.");
    prescriptionDocId = prescription.id;
  }

  const { specialRequestTtlDays } = await getSettings();
  const expiresAt = new Date(
    Date.now() + specialRequestTtlDays * 24 * 60 * 60 * 1000,
  );

  const request = await prisma.specialRequest.create({
    data: {
      patientId,
      description: parsed.data.description,
      qty: parsed.data.qty,
      urgency: parsed.data.urgency,
      prescriptionDocId,
      status: "SENT",
      expiresAt,
    },
  });

  publishAll(["ops"], {
    type: "ops:activity",
    label: "Nueva solicitud especial de farmacia",
    detail: parsed.data.description,
    tone: "blue",
  });

  revalidatePharmacy();
  return { ok: true, requestId: request.id };
}

/**
 * "Aceptar y agregar" o "Rechazar" la cotización (spec §6.3). Aceptar mete la
 * solicitud al carrito como línea especial con el precio cotizado.
 */
export async function respondToQuote(input: {
  requestId: string;
  accept: boolean;
}): Promise<ActionResult<{ cart: CartLineDTO[] }>> {
  const { patientId } = await requirePatient();

  const parsed = z
    .object({ requestId: idSchema, accept: z.boolean() })
    .safeParse(input);
  if (!parsed.success) return fail("No pudimos registrar tu respuesta.");

  const request = await prisma.specialRequest.findFirst({
    where: { id: parsed.data.requestId, patientId },
  });
  if (!request) return fail("No encontramos esa solicitud.");
  if (request.status !== "QUOTED") {
    return fail("Esta solicitud ya no está esperando tu respuesta.");
  }
  if (request.expiresAt && request.expiresAt.getTime() < Date.now()) {
    await prisma.specialRequest.update({
      where: { id: request.id },
      data: { status: "EXPIRED" },
    });
    revalidatePharmacy();
    return fail("La cotización venció. Envía la solicitud de nuevo.");
  }

  if (!parsed.data.accept) {
    await prisma.specialRequest.update({
      where: { id: request.id },
      data: { status: "REJECTED" },
    });
    revalidatePharmacy();
    return { ok: true, cart: await getCart(patientId) };
  }

  await prisma.$transaction(async (tx) => {
    await tx.specialRequest.update({
      where: { id: request.id },
      data: { status: "ACCEPTED" },
    });
    const already = await tx.cartItem.findFirst({
      where: { patientId, specialRequestId: request.id },
    });
    if (!already) {
      await tx.cartItem.create({
        data: { patientId, specialRequestId: request.id, qty: request.qty },
      });
    }
  });

  revalidatePharmacy();
  return { ok: true, cart: await getCart(patientId) };
}

// -------------------------------------------------- Pedido y pago (§6.4)

const placeOrderSchema = z.object({
  fulfillment: z.enum(FULFILLMENTS),
  address: z.string().trim().max(160).optional(),
  deliveryWindow: z.string().trim().max(60).optional(),
  paymentMethodId: z.string().optional(),
  /** El cobro que `prepareOrderPayment` dejó autorizado. */
  paymentIntentId: z.string().optional(),
  /** Receta que el paciente adjunta para los productos que la exigen. */
  prescriptionDocId: z.string().nullish(),
});

export type PlaceOrderInput = z.infer<typeof placeOrderSchema>;

async function nextOrderFolio(): Promise<string> {
  const count = await prisma.pharmacyOrder.count();
  return `F-${2040 + count}`;
}

/**
 * El total del carrito con los precios del servidor, para apartar el dinero.
 *
 * No repite las validaciones de `placeOrder` —receta, existencias, líneas
 * especiales—: esas van donde se crea el pedido. Si el total cambiara entre
 * un paso y otro, `placeOrder` suelta la autorización y lo dice.
 */
async function totalDelCarrito(
  patientId: string,
  fulfillment: Fulfillment,
): Promise<number> {
  const [items, settings] = await Promise.all([
    prisma.cartItem.findMany({
      where: { patientId },
      include: { product: true, specialRequest: true },
    }),
    getSettings(),
  ]);

  const subtotal = items.reduce((sum, item) => {
    const unit = item.product
      ? item.product.priceMXN
      : (item.specialRequest?.quotePrice ?? 0);
    return sum + unit * item.qty;
  }, 0);

  return subtotal + (fulfillment === "HOME" ? settings.homeDeliveryFee : 0);
}

/**
 * Aparta el dinero del pedido antes de tocar las existencias (spec §6.4).
 *
 * Igual que en las citas: el banco puede pedir 3-D Secure y eso solo lo
 * resuelve el navegador, así que el cobro se parte en dos pasos.
 */
export async function prepareOrderPayment(input: {
  fulfillment: Fulfillment;
  paymentMethodId: string;
}): Promise<PreparedPayment> {
  const { patientId } = await requirePatient();

  const method = await prisma.paymentMethod.findUnique({
    where: { id: input.paymentMethodId },
  });
  if (!method || method.patientId !== patientId) {
    return { ok: false, error: "No encontramos esa tarjeta." };
  }

  const total = await totalDelCarrito(patientId, input.fulfillment);
  if (total <= 0) return { ok: false, error: "Tu carrito está vacío." };

  const customerRef = await ensureGatewayCustomer(patientId);
  const intent = await paymentProvider().createIntent({
    amount: total,
    description: "Pedido de farmacia · Salud Vital",
    customerRef,
    methodRef: method.token,
    metadata: { patientId, concepto: "farmacia" },
  });

  if (intent.status === "authorized") {
    return { ok: true, status: "authorized", paymentIntentId: intent.intentId };
  }
  if (intent.status === "requires_action" && intent.clientSecret) {
    return {
      ok: true,
      status: "requires_action",
      paymentIntentId: intent.intentId,
      clientSecret: intent.clientSecret,
    };
  }
  return {
    ok: false,
    error: intent.error ?? "No pudimos procesar el pago. Intenta con otra tarjeta.",
  };
}

/**
 * Confirmar y pagar. El cobro se hace **antes** de crear el pedido para no
 * dejar pedidos fantasma si el banco rechaza; el descuento de existencias va
 * dentro de la transacción y vuelve a comprobar el stock.
 */
export async function placeOrder(
  input: PlaceOrderInput,
): Promise<
  ActionResult<{ orderId: string; folio: string; fulfillment: Fulfillment }>
> {
  const { patientId } = await requirePatient();

  const parsed = placeOrderSchema.safeParse(input);
  if (!parsed.success) return fail("Revisa los datos de tu pedido.");
  const data = parsed.data;

  const items = await prisma.cartItem.findMany({
    where: { patientId },
    include: { product: true, specialRequest: true },
    orderBy: { id: "asc" },
  });
  if (items.length === 0) return fail("Tu carrito está vacío.");

  // --- Existencias y precios, tomados del servidor y no del cliente
  const lines: OrderLine[] = [];
  for (const item of items) {
    if (item.product) {
      if (!item.product.active) {
        return fail(`${item.product.name} ya no está disponible.`);
      }
      if (item.qty > item.product.stock) {
        return fail(
          `Solo quedan ${item.product.stock} de ${item.product.name}. Ajusta la cantidad.`,
        );
      }
      lines.push({
        name: `${item.product.name} · ${item.product.presentation}`,
        qty: item.qty,
        unitPrice: item.product.priceMXN,
        productId: item.product.id,
      });
      continue;
    }

    if (!item.specialRequest || item.specialRequest.status !== "ACCEPTED") {
      return fail("Una de las líneas especiales ya no es válida. Quítala y vuelve a intentar.");
    }
    lines.push({
      name: item.specialRequest.description,
      qty: item.qty,
      unitPrice: item.specialRequest.quotePrice ?? 0,
      specialRequestId: item.specialRequest.id,
    });
  }

  // --- Receta obligatoria (spec §6.4): se valida aquí, nunca solo en la UI
  const needsPrescription = items.some((item) => item.product?.requiresPrescription);
  let prescriptionDocId: string | null = null;

  if (needsPrescription) {
    if (!data.prescriptionDocId) {
      return fail(
        "Hay medicamentos que requieren receta. Adjunta una receta vigente para continuar.",
      );
    }
    const prescription = await prisma.prescription.findFirst({
      where: {
        id: data.prescriptionDocId,
        record: { patientId },
        validUntil: { gte: new Date() },
      },
      select: { id: true },
    });
    if (!prescription) {
      return fail("Esa receta no es tuya o ya venció. Elige otra receta vigente.");
    }
    prescriptionDocId = prescription.id;
  }

  // --- Entrega
  const { homeDeliveryFee } = await getSettings();
  const shippingFee = data.fulfillment === "HOME" ? homeDeliveryFee : 0;
  let address: string | null = null;
  let deliveryWindow: string | null = null;

  if (data.fulfillment === "HOME") {
    const patient = await prisma.patient.findUnique({
      where: { id: patientId },
      select: { address: true },
    });
    address = data.address?.trim() || patient?.address || null;
    if (!address) {
      return fail("Agrega una dirección de entrega para el envío a domicilio.");
    }
    const windows = deliveryWindows();
    deliveryWindow =
      data.deliveryWindow && windows.includes(data.deliveryWindow)
        ? data.deliveryWindow
        : windows[0];
  }

  const subtotal = lines.reduce((sum, line) => sum + line.unitPrice * line.qty, 0);
  const total = subtotal + shippingFee;

  /*
   * --- Cobro: el dinero ya quedó apartado en `prepareOrderPayment`. Aquí se
   * comprueba contra la pasarela —el folio llegó por el navegador— y se cobra
   * justo antes de tocar las existencias.
   */
  let providerRef: string | null = null;
  const provider = paymentProvider();
  if (total > 0) {
    if (!data.paymentIntentId) return fail("Falta el pago del pedido.");

    const cobro = await provider.retrieveIntent(data.paymentIntentId);
    if (cobro.status !== "authorized") {
      return fail(cobro.error ?? "El pago no se completó. Intenta de nuevo.");
    }
    if (cobro.metadata.patientId !== patientId) {
      return fail("Ese pago no corresponde a tu cuenta.");
    }
    if (cobro.amount !== total) {
      await provider.cancelIntent(data.paymentIntentId);
      return fail("El total del pedido cambió. Revísalo e intenta de nuevo.");
    }

    const cobrado = await provider.captureIntent(data.paymentIntentId);
    if (cobrado.status !== "succeeded") {
      return fail(cobrado.error ?? "No pudimos completar el cobro.");
    }
    providerRef = cobrado.providerRef;
  }

  const folio = await nextOrderFolio();

  const order = await prisma.$transaction(async (tx) => {
    // El stock se vuelve a comprobar dentro de la transacción: entre la
    // revisión de arriba y este punto pudo entrar otro pedido.
    for (const line of lines) {
      if (!line.productId) continue;
      const fresh = await tx.product.findUnique({ where: { id: line.productId } });
      if (!fresh || fresh.stock < line.qty) {
        throw new Error(`SIN_STOCK:${line.name}`);
      }
      await tx.product.update({
        where: { id: line.productId },
        data: { stock: fresh.stock - line.qty },
      });
    }

    const created = await tx.pharmacyOrder.create({
      data: {
        folio,
        patientId,
        lines: JSON.stringify(lines),
        fulfillment: data.fulfillment,
        shippingFee,
        address,
        deliveryWindow,
        prescriptionDocId,
        status: "PAID",
        total,
        qrNonce: randomBytes(12).toString("base64url"),
      },
    });

    await tx.payment.create({
      data: {
        pharmacyOrderId: created.id,
        amount: total,
        method: "CARD_ONLINE",
        provider: paymentProvider().name,
        providerRef,
        status: "PAID",
        paidAt: new Date(),
      },
    });

    await tx.cartItem.deleteMany({ where: { patientId } });

    return created;
  }).catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : "";
    if (message.startsWith("SIN_STOCK:")) {
      /*
       * Decía "no te cobramos" y el cargo se quedaba hecho. Ahora se devuelve
       * de verdad antes de dar la mala noticia.
       */
      if (providerRef) await provider.refund(providerRef, total);
      return {
        failure: `Se agotó ${message.slice("SIN_STOCK:".length)} mientras pagabas. Te devolvimos el cargo.`,
      };
    }
    throw error;
  });

  if ("failure" in order) return fail(order.failure);

  await audit({
    actorId: null,
    action: "PHARMACY_ORDER_PLACED",
    entityType: "PharmacyOrder",
    entityId: order.id,
    detail: { folio, total, fulfillment: data.fulfillment },
  });

  await notifyPatient(patientId, {
    type: "ORDER_UPDATE",
    title: "¡Pedido confirmado!",
    body:
      data.fulfillment === "PICKUP"
        ? `${folio} · lo preparamos y te avisamos cuando esté listo para recoger.`
        : `${folio} · sale a tu domicilio en la ventana ${deliveryWindow}.`,
    link: "/app/farmacia",
    channels: ["INAPP", "PUSH"],
  });

  publishAll(["ops"], {
    type: "ops:activity",
    label: "Pedido de farmacia pagado",
    detail: `${folio} · ${money(total)}`,
    tone: "green",
  });

  revalidatePharmacy();
  return { ok: true, orderId: order.id, folio, fulfillment: data.fulfillment };
}

// ------------------------------------------------- Panel de farmacia (§9.6)

const quoteSchema = z.object({
  requestId: idSchema,
  price: z.number().int().min(1, "Escribe el precio").max(200_000),
  availability: z.string().trim().min(2, "Escribe la disponibilidad").max(80),
  delivery: z.string().trim().min(2, "Escribe la entrega estimada").max(80),
});

export type QuoteInput = z.infer<typeof quoteSchema>;

/** Responder una solicitud especial con precio, disponibilidad y entrega. */
export async function quoteSpecialRequest(
  input: QuoteInput,
): Promise<ActionResult<{ patientFirstName: string }>> {
  const user = await requirePharmacyWrite();
  if (isDenied(user)) return fail(user.error);

  const parsed = quoteSchema.safeParse(input);
  if (!parsed.success) {
    return fail(parsed.error.issues[0]?.message ?? "Revisa la cotización.");
  }

  const request = await prisma.specialRequest.findUnique({
    where: { id: parsed.data.requestId },
    include: { patient: { select: { id: true, user: { select: { name: true } } } } },
  });
  if (!request) return fail("No encontramos esa solicitud.");
  if (request.status !== "SENT") {
    return fail("Esta solicitud ya fue respondida.");
  }

  await prisma.specialRequest.update({
    where: { id: request.id },
    data: {
      status: "QUOTED",
      quotePrice: parsed.data.price,
      quoteAvailability: parsed.data.availability,
      quoteDelivery: parsed.data.delivery,
      quotedBy: user.name,
      quotedAt: new Date(),
    },
  });

  await audit({
    actorId: user.id,
    action: "SPECIAL_REQUEST_QUOTED",
    entityType: "SpecialRequest",
    entityId: request.id,
    detail: { price: parsed.data.price },
  });

  await notifyPatient(request.patientId, {
    type: "ORDER_UPDATE",
    title: "Tu solicitud ya tiene cotización",
    body: `${request.description} · ${money(parsed.data.price)} · ${parsed.data.delivery}`,
    link: "/app/farmacia",
    channels: ["INAPP", "PUSH", "EMAIL"],
    externalBody: "Farmacia ya respondió tu solicitud especial en la app de Salud Vital.",
  });

  publishAll([`patient:${request.patientId}`], {
    type: "order:status",
    orderId: request.id,
    status: "QUOTED",
  });

  revalidatePharmacy();
  return { ok: true, patientFirstName: request.patient.user.name.split(" ")[0] };
}

/**
 * Avanza el pedido una etapa (spec §6.4) y avisa al paciente en cada cambio,
 * que es justo lo que §9.6 pide. El salto lo calcula el servidor a partir del
 * estado real y de la forma de entrega: el cliente no propone destino.
 */
export async function advancePharmacyOrder(
  orderId: string,
): Promise<ActionResult<{ status: PharmacyOrderStatus; statusLabel: string }>> {
  const user = await requirePharmacyWrite();
  if (isDenied(user)) return fail(user.error);
  if (!idSchema.safeParse(orderId).success) return fail("No encontramos el pedido.");

  const order = await prisma.pharmacyOrder.findUnique({ where: { id: orderId } });
  if (!order) return fail("No encontramos el pedido.");

  const status = order.status as PharmacyOrderStatus;
  const next = nextOrderStatus(status, order.fulfillment as Fulfillment);
  if (!next) {
    return fail(
      status === "CANCELLED"
        ? "Este pedido está cancelado."
        : "Este pedido ya se entregó.",
    );
  }

  return moveOrder({ order, next, actorId: user.id, source: "panel" });
}

type OrderRow = {
  id: string;
  folio: string;
  patientId: string;
  fulfillment: string;
  status: string;
  address: string | null;
  deliveryWindow: string | null;
};

/** Cambio de estado + aviso al paciente + evento en vivo, en un solo lugar. */
async function moveOrder({
  order,
  next,
  actorId,
  source,
}: {
  order: OrderRow;
  next: PharmacyOrderStatus;
  actorId: string;
  source: "panel" | "qr";
}): Promise<ActionResult<{ status: PharmacyOrderStatus; statusLabel: string }>> {
  const isFinal = next === "PICKED_UP" || next === "DELIVERED";

  await prisma.pharmacyOrder.update({
    where: { id: order.id },
    data: { status: next, pickedUpAt: isFinal ? new Date() : null },
  });

  await audit({
    actorId,
    action: "PHARMACY_ORDER_ADVANCED",
    entityType: "PharmacyOrder",
    entityId: order.id,
    detail: { from: order.status, to: next, source },
  });

  const body: Record<PharmacyOrderStatus, string> = {
    PLACED: `${order.folio} registrado.`,
    PAID: `${order.folio} pagado.`,
    PREPARING: `${order.folio} · ya lo estamos preparando.`,
    READY_FOR_PICKUP: `${order.folio} · recógelo en el mostrador de farmacia con tu código QR.`,
    OUT_FOR_DELIVERY: `${order.folio} · va en camino${order.deliveryWindow ? ` (${order.deliveryWindow})` : ""}.`,
    DELIVERED: `${order.folio} · entregado en ${order.address ?? "tu domicilio"}.`,
    PICKED_UP: `${order.folio} · recogido en la clínica. ¡Gracias!`,
    CANCELLED: `${order.folio} · cancelado.`,
  };

  await notifyPatient(order.patientId, {
    type: "ORDER_UPDATE",
    title: PHARMACY_ORDER_STATUS_LABEL[next],
    body: body[next],
    link: "/app/farmacia",
    channels: next === "READY_FOR_PICKUP" ? ["INAPP", "PUSH", "EMAIL"] : ["INAPP", "PUSH"],
    externalBody: "Tu pedido de farmacia cambió de estado en la app de Salud Vital.",
  });

  const channels: EventChannel[] = [`patient:${order.patientId}`, "ops"];
  publishAll(channels, { type: "order:status", orderId: order.id, status: next });

  // La actividad de Operación no lleva datos clínicos (spec §9.1).
  publishAll(["ops"], {
    type: "ops:activity",
    label: `Pedido ${PHARMACY_ORDER_STATUS_LABEL[next].toLowerCase()}`,
    detail: order.folio,
    tone: isFinal ? "green" : "blue",
  });

  revalidatePharmacy();
  return { ok: true, status: next, statusLabel: PHARMACY_ORDER_STATUS_LABEL[next] };
}

/** Cancelar un pedido desde el mostrador (devolución al inventario incluida). */
export async function cancelPharmacyOrder(input: {
  orderId: string;
  reason: string;
}): Promise<ActionResult> {
  const user = await requirePharmacyWrite();
  if (isDenied(user)) return fail(user.error);

  const parsed = z
    .object({ orderId: idSchema, reason: z.string().trim().min(3).max(140) })
    .safeParse(input);
  if (!parsed.success) return fail("Escribe el motivo de la cancelación.");

  const order = await prisma.pharmacyOrder.findUnique({
    where: { id: parsed.data.orderId },
  });
  if (!order) return fail("No encontramos el pedido.");
  if (order.status === "CANCELLED") return fail("Este pedido ya está cancelado.");
  if (order.status === "PICKED_UP" || order.status === "DELIVERED") {
    return fail("Un pedido entregado ya no se cancela.");
  }

  let lines: OrderLine[] = [];
  try {
    const parsedLines = JSON.parse(order.lines);
    if (Array.isArray(parsedLines)) lines = parsedLines as OrderLine[];
  } catch {
    lines = [];
  }

  await prisma.$transaction(async (tx) => {
    await tx.pharmacyOrder.update({
      where: { id: order.id },
      data: { status: "CANCELLED" },
    });
    // Lo que no salió del mostrador vuelve a existencias.
    for (const line of lines) {
      if (!line.productId) continue;
      const product = await tx.product.findUnique({ where: { id: line.productId } });
      if (!product) continue;
      await tx.product.update({
        where: { id: product.id },
        data: { stock: product.stock + line.qty },
      });
    }
  });

  await audit({
    actorId: user.id,
    action: "PHARMACY_ORDER_CANCELLED",
    entityType: "PharmacyOrder",
    entityId: order.id,
    detail: { reason: parsed.data.reason, from: order.status },
  });

  await notifyPatient(order.patientId, {
    type: "ORDER_UPDATE",
    title: "Tu pedido se canceló",
    body: `${order.folio} · ${parsed.data.reason}. El cobro se reembolsa en los próximos días hábiles.`,
    link: "/app/farmacia",
    channels: ["INAPP", "PUSH", "EMAIL"],
    externalBody: "Tu pedido de farmacia se canceló. Revisa los detalles en la app.",
  });

  publishAll([`patient:${order.patientId}`], {
    type: "order:status",
    orderId: order.id,
    status: "CANCELLED",
  });

  revalidatePharmacy();
  return { ok: true };
}

// ------------------------------------------------- Entrega con QR (§9.5)

const ORDER_QR_SCOPE = "qr-pedido";

/**
 * Entrega del pick-up leyendo el QR del pedido o capturando su folio.
 *
 * El token va firmado y ligado al `qrNonce` del pedido, así que una captura de
 * pantalla vieja de otro pedido no sirve. Solo entrega lo que ya está listo.
 */
export async function pickUpOrder(input: {
  token?: string;
  folio?: string;
}): Promise<
  ActionResult<{ folio: string; patientName: string; statusLabel: string }>
> {
  const user = await requirePharmacyWrite();
  if (isDenied(user)) return fail(user.error);

  let order: Awaited<ReturnType<typeof prisma.pharmacyOrder.findFirst>> = null;

  if (input.token) {
    const verified = verifySignedToken(input.token, ORDER_QR_SCOPE);
    if (!verified.ok) {
      const messages = {
        EXPIRED: "El código del pedido ya venció. Búscalo por folio.",
        BAD_SIGNATURE: "Ese código no es de un pedido de Salud Vital.",
        MALFORMED: "Ese código no es de un pedido de Salud Vital.",
      } as const;
      return fail(messages[verified.reason]);
    }
    const [orderId, nonce] = verified.payload.split(":");
    if (!orderId || !nonce) return fail("Ese código no es de un pedido de Salud Vital.");
    order = await prisma.pharmacyOrder.findFirst({ where: { id: orderId, qrNonce: nonce } });
  } else if (input.folio) {
    order = await prisma.pharmacyOrder.findUnique({
      where: { folio: input.folio.trim().toUpperCase() },
    });
  }

  if (!order) return fail("No encontramos ese pedido.");

  const patient = await prisma.patient.findUnique({
    where: { id: order.patientId },
    select: { user: { select: { name: true } } },
  });
  const patientName = patient?.user.name ?? "Paciente";

  if (order.fulfillment !== "PICKUP") {
    return fail(`${order.folio} es un envío a domicilio, no un pick-up.`);
  }
  if (order.status === "PICKED_UP") {
    return fail(`${order.folio} ya se había entregado.`);
  }
  if (order.status !== "READY_FOR_PICKUP") {
    return fail(
      `${order.folio} todavía está en ${PHARMACY_ORDER_STATUS_LABEL[order.status as PharmacyOrderStatus].toLowerCase()}.`,
    );
  }

  const result = await moveOrder({
    order,
    next: "PICKED_UP",
    actorId: user.id,
    source: "qr",
  });
  if (!result.ok) return result;

  return {
    ok: true,
    folio: order.folio,
    patientName,
    statusLabel: result.statusLabel,
  };
}

// -------------------------------------------------- Catálogo e inventario

const productSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(2, "Escribe el nombre").max(80),
  presentation: z.string().trim().min(2, "Escribe la presentación").max(80),
  priceMXN: z.number().int().min(1, "Escribe el precio").max(200_000),
  category: z.enum(PRODUCT_CATEGORIES),
  requiresPrescription: z.boolean(),
  stock: z.number().int().min(0).max(9_999),
  active: z.boolean(),
});

export type ProductInput = z.infer<typeof productSchema>;

/** Alta y edición del catálogo con existencias (spec §9.6). */
export async function savePharmacyProduct(
  input: ProductInput,
): Promise<ActionResult<{ productId: string; created: boolean }>> {
  const user = await requirePharmacyWrite();
  if (isDenied(user)) return fail(user.error);

  const parsed = productSchema.safeParse(input);
  if (!parsed.success) {
    return fail(parsed.error.issues[0]?.message ?? "Revisa los datos del producto.");
  }
  const { id, ...data } = parsed.data;

  const product = id
    ? await prisma.product.update({ where: { id }, data })
    : await prisma.product.create({ data });

  await audit({
    actorId: user.id,
    action: id ? "PRODUCT_UPDATED" : "PRODUCT_CREATED",
    entityType: "Product",
    entityId: product.id,
    detail: { name: data.name, stock: data.stock, price: data.priceMXN },
  });

  revalidatePharmacy();
  return { ok: true, productId: product.id, created: !id };
}
