import "server-only";

import QRCode from "qrcode";

import { prisma } from "@/lib/db";
import { createSignedToken } from "@/lib/crypto";
import { gatewayConfig } from "@/lib/payments";
import type { GatewayConfig } from "@/lib/stripe-browser";
import { signedUrl } from "@/lib/storage";
import { getSettings } from "@/server/queries/settings";
import {
  ADVANCE_LABEL,
  FULFILLMENT_LABEL,
  nextOrderStatus,
} from "@/lib/pharmacy-order";
import { dayMonth, minutesInDay, shortDateTime, sinceLabel } from "@/lib/format";
import {
  PHARMACY_ORDER_STATUS_LABEL,
  PRODUCT_CATEGORIES,
  PRODUCT_CATEGORY_LABEL,
  URGENCY_LABEL,
  type Fulfillment,
  type PharmacyOrderStatus,
  type ProductCategory,
  type SpecialRequestStatus,
  type Urgency,
} from "@/lib/enums";

/**
 * Cargadores de Farmacia (spec §7.9 paciente, §9.6 panel).
 *
 * Todo sale en DTO planos (fechas ya formateadas, montos en pesos) para que
 * los componentes de cliente no tengan que tocar Prisma ni zonas horarias.
 *
 * Privacidad (spec §4.2 regla 7): de aquí no sale contenido clínico hacia el
 * panel salvo la receta que el propio paciente adjuntó a una solicitud
 * especial, que es justo lo que §9.6 pide que farmacia pueda ver.
 */

// ------------------------------------------------------------- Compartido

// La máquina de estados vive en `@/lib/pharmacy-order` para que la puedan
// usar también los componentes de cliente; se reexporta aquí por comodidad
// de quien ya pedía los DTO a este módulo.
export { FULFILLMENT_LABEL, nextOrderStatus } from "@/lib/pharmacy-order";

export type OrderLine = {
  name: string;
  qty: number;
  unitPrice: number;
  productId?: string;
  specialRequestId?: string;
};

function parseOrderLines(json: string): OrderLine[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as OrderLine[]) : [];
  } catch {
    return [];
  }
}

type RawPrescriptionItem = {
  drug?: string;
  dose?: string;
  frequency?: string;
  duration?: string;
  notes?: string;
};

export type PrescriptionDrug = {
  drug: string;
  dose: string;
  frequency: string;
  duration: string;
};

function parsePrescriptionDrugs(json: string): PrescriptionDrug[] {
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return (parsed as RawPrescriptionItem[]).map((item) => ({
      drug: item.drug ?? "",
      dose: item.dose ?? "",
      frequency: item.frequency ?? "",
      duration: item.duration ?? "",
    }));
  } catch {
    return [];
  }
}

/**
 * Token firmado del pedido: es lo que viaja dentro del QR de pick-up.
 * Vive lo mismo que la ventana razonable para recoger (7 días).
 */
const ORDER_QR_SCOPE = "qr-pedido";
const ORDER_QR_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function buildOrderToken(orderId: string, nonce: string): string {
  return createSignedToken(`${orderId}:${nonce}`, ORDER_QR_TTL_MS, ORDER_QR_SCOPE);
}

async function orderQrDataUrl(orderId: string, nonce: string): Promise<string> {
  return QRCode.toDataURL(buildOrderToken(orderId, nonce), {
    width: 520,
    margin: 1,
    errorCorrectionLevel: "M",
    color: { dark: "#0E3B52", light: "#FFFFFF" },
  });
}

// ------------------------------------------------------- Paciente (§7.9)

export type ProductDTO = {
  id: string;
  name: string;
  presentation: string;
  priceMXN: number;
  category: ProductCategory;
  categoryLabel: string;
  requiresPrescription: boolean;
  stock: number;
  imageUrl: string | null;
};

export type CartLineDTO = {
  /** Id del `CartItem`, que es lo que mueven las acciones. */
  id: string;
  productId: string | null;
  specialRequestId: string | null;
  name: string;
  presentation: string;
  unitPrice: number;
  qty: number;
  requiresPrescription: boolean;
  /** Existencia disponible; `null` en las líneas de solicitud especial. */
  stock: number | null;
  imageUrl: string | null;
};

export type PrescriptionOption = {
  id: string;
  professionalName: string;
  issuedLabel: string;
  /** "Adjuntar receta de Dr. Jorge Salinas (3 nov)" */
  attachLabel: string;
  drugs: string[];
};

export type SpecialRequestDTO = {
  id: string;
  description: string;
  qty: number;
  urgency: Urgency;
  urgencyLabel: string;
  status: SpecialRequestStatus;
  createdAtLabel: string;
  quotePrice: number | null;
  quoteAvailability: string | null;
  quoteDelivery: string | null;
  /** Ya está agregada al carrito como línea especial. */
  inCart: boolean;
};

export type SavedCardDTO = { id: string; label: string };

export type PharmacyHome = {
  products: ProductDTO[];
  categories: { value: ProductCategory | "TODOS"; label: string }[];
  cart: CartLineDTO[];
  requests: SpecialRequestDTO[];
  prescriptions: PrescriptionOption[];
  cards: SavedCardDTO[];
  /** Pasarela activa y su llave pública (ver `PaymentContext`). */
  gateway: GatewayConfig;
  address: string | null;
  deliveryWindows: string[];
  homeDeliveryFee: number;
  /** Receta que llega por `?receta=`, ya validada como del paciente y vigente. */
  prefillPrescriptionId: string | null;
};

/** Ventanas de entrega ofrecidas hoy (spec §7.9: "ventana horaria"). */
export function deliveryWindows(now = new Date()): string[] {
  const windows: string[] = [];
  if (minutesInDay(now) < 15 * 60) windows.push("Hoy de 16:00 a 19:00");
  windows.push("Mañana de 9:00 a 13:00", "Mañana de 14:00 a 18:00");
  return windows;
}

export async function getPharmacyHome(
  patientId: string,
  options: { prescriptionId?: string | null; now?: Date } = {},
): Promise<PharmacyHome> {
  const now = options.now ?? new Date();

  const [products, cartItems, requests, prescriptions, cards, patient] =
    await Promise.all([
      prisma.product.findMany({
        where: { active: true },
        orderBy: [{ category: "asc" }, { name: "asc" }],
      }),
      prisma.cartItem.findMany({
        where: { patientId },
        include: { product: true, specialRequest: true },
        orderBy: { id: "asc" },
      }),
      prisma.specialRequest.findMany({
        where: { patientId },
        orderBy: { createdAt: "desc" },
        take: 8,
      }),
      prisma.prescription.findMany({
        where: { record: { patientId }, validUntil: { gte: now } },
        orderBy: { issuedAt: "desc" },
        include: { professional: { include: { user: true } } },
      }),
      prisma.paymentMethod.findMany({
        where: { patientId },
        orderBy: { isDefault: "desc" },
      }),
      prisma.patient.findUnique({
        where: { id: patientId },
        select: { address: true },
      }),
    ]);

  const productDTOs = products.map(toProductDTO);
  const present = new Set(productDTOs.map((p) => p.category));
  const { homeDeliveryFee } = await getSettings();

  const specialInCart = new Set(
    cartItems
      .map((item) => item.specialRequestId)
      .filter((id): id is string => Boolean(id)),
  );

  return {
    products: productDTOs,
    categories: [
      { value: "TODOS" as const, label: "Todos" },
      ...PRODUCT_CATEGORIES.filter((c) => present.has(c)).map((c) => ({
        value: c,
        label: PRODUCT_CATEGORY_LABEL[c],
      })),
    ],
    cart: cartItems.map(toCartLine),
    requests: requests.map((request) => ({
      id: request.id,
      description: request.description,
      qty: request.qty,
      urgency: request.urgency as Urgency,
      urgencyLabel: URGENCY_LABEL[request.urgency as Urgency],
      status: request.status as SpecialRequestStatus,
      createdAtLabel: sinceLabel(request.createdAt, now),
      quotePrice: request.quotePrice,
      quoteAvailability: request.quoteAvailability,
      quoteDelivery: request.quoteDelivery,
      inCart: specialInCart.has(request.id),
    })),
    prescriptions: prescriptions.map((p) => {
      const professionalName = `${p.professional.title} ${p.professional.user.name}`;
      const issuedLabel = dayMonth(p.issuedAt);
      return {
        id: p.id,
        professionalName,
        issuedLabel,
        attachLabel: `Adjuntar receta de ${professionalName} (${issuedLabel})`,
        drugs: parsePrescriptionDrugs(p.items).map((d) => d.drug),
      };
    }),
    cards: cards.map((card) => ({
      id: card.id,
      label: `${card.brand} •••• ${card.last4} · Vence ${String(card.expMonth).padStart(2, "0")}/${String(card.expYear).slice(-2)}`,
    })),
    gateway: gatewayConfig(),
    address: patient?.address ?? null,
    deliveryWindows: deliveryWindows(now),
    homeDeliveryFee,
    prefillPrescriptionId:
      options.prescriptionId &&
      prescriptions.some((p) => p.id === options.prescriptionId)
        ? options.prescriptionId
        : null,
  };
}

type ProductRow = {
  id: string;
  name: string;
  presentation: string;
  priceMXN: number;
  category: string;
  requiresPrescription: boolean;
  stock: number;
  imageKey: string | null;
};

function toProductDTO(product: ProductRow): ProductDTO {
  const category = product.category as ProductCategory;
  return {
    id: product.id,
    name: product.name,
    presentation: product.presentation,
    priceMXN: product.priceMXN,
    category,
    categoryLabel: PRODUCT_CATEGORY_LABEL[category] ?? PRODUCT_CATEGORY_LABEL.OTROS,
    requiresPrescription: product.requiresPrescription,
    stock: product.stock,
    imageUrl: product.imageKey ? signedUrl(product.imageKey) : null,
  };
}

type CartRow = {
  id: string;
  productId: string | null;
  specialRequestId: string | null;
  qty: number;
  product: ProductRow | null;
  specialRequest: {
    id: string;
    description: string;
    quotePrice: number | null;
  } | null;
};

export function toCartLine(item: CartRow): CartLineDTO {
  if (item.product) {
    return {
      id: item.id,
      productId: item.product.id,
      specialRequestId: null,
      name: item.product.name,
      presentation: item.product.presentation,
      unitPrice: item.product.priceMXN,
      qty: item.qty,
      requiresPrescription: item.product.requiresPrescription,
      stock: item.product.stock,
      imageUrl: item.product.imageKey ? signedUrl(item.product.imageKey) : null,
    };
  }

  return {
    id: item.id,
    productId: null,
    specialRequestId: item.specialRequestId,
    name: item.specialRequest?.description ?? "Solicitud especial",
    presentation: "Solicitud especial cotizada",
    unitPrice: item.specialRequest?.quotePrice ?? 0,
    qty: item.qty,
    // La receta de una solicitud especial ya se revisó al cotizarla.
    requiresPrescription: false,
    stock: null,
    imageUrl: null,
  };
}

/** Carrito del paciente, listo para devolver desde una acción. */
export async function getCart(patientId: string): Promise<CartLineDTO[]> {
  const items = await prisma.cartItem.findMany({
    where: { patientId },
    include: { product: true, specialRequest: true },
    orderBy: { id: "asc" },
  });
  return items.map(toCartLine);
}

// --------------------------------------------------- Mis pedidos (§7.9)

export type PatientOrderDTO = {
  id: string;
  folio: string;
  status: PharmacyOrderStatus;
  statusLabel: string;
  fulfillment: Fulfillment;
  fulfillmentLabel: string;
  lines: OrderLine[];
  shippingFee: number;
  total: number;
  address: string | null;
  deliveryWindow: string | null;
  createdAtLabel: string;
  /** QR de recolección; solo en pick-up que aún no se entrega. */
  qrDataUrl: string | null;
};

export async function getPatientOrders(
  patientId: string,
): Promise<PatientOrderDTO[]> {
  const orders = await prisma.pharmacyOrder.findMany({
    where: { patientId },
    orderBy: { createdAt: "desc" },
    take: 20,
  });

  return Promise.all(
    orders.map(async (order) => {
      const status = order.status as PharmacyOrderStatus;
      const fulfillment = order.fulfillment as Fulfillment;
      const showQr =
        fulfillment === "PICKUP" &&
        status !== "PICKED_UP" &&
        status !== "DELIVERED" &&
        status !== "CANCELLED";

      return {
        id: order.id,
        folio: order.folio,
        status,
        statusLabel: PHARMACY_ORDER_STATUS_LABEL[status],
        fulfillment,
        fulfillmentLabel: FULFILLMENT_LABEL[fulfillment],
        lines: parseOrderLines(order.lines),
        shippingFee: order.shippingFee,
        total: order.total,
        address: order.address,
        deliveryWindow: order.deliveryWindow,
        createdAtLabel: shortDateTime(order.createdAt),
        qrDataUrl: showQr ? await orderQrDataUrl(order.id, order.qrNonce) : null,
      };
    }),
  );
}

// ------------------------------------------------------- Panel (§9.6)

export type DeskOrderDTO = {
  id: string;
  folio: string;
  patientName: string;
  status: PharmacyOrderStatus;
  statusLabel: string;
  fulfillment: Fulfillment;
  fulfillmentLabel: string;
  lines: OrderLine[];
  total: number;
  address: string | null;
  deliveryWindow: string | null;
  createdAtLabel: string;
  sinceLabel: string;
  nextStatus: PharmacyOrderStatus | null;
  nextLabel: string | null;
};

export type DeskRequestDTO = {
  id: string;
  patientName: string;
  description: string;
  qty: number;
  urgency: Urgency;
  urgencyLabel: string;
  status: SpecialRequestStatus;
  createdAtLabel: string;
  sinceLabel: string;
  prescription: {
    professionalName: string;
    issuedLabel: string;
    drugs: PrescriptionDrug[];
  } | null;
  quote: {
    price: number;
    availability: string;
    delivery: string;
    quotedBy: string | null;
  } | null;
};

export type InventoryRowDTO = {
  id: string;
  name: string;
  presentation: string;
  priceMXN: number;
  category: ProductCategory;
  categoryLabel: string;
  requiresPrescription: boolean;
  stock: number;
  active: boolean;
};

export type PharmacyDesk = {
  orders: DeskOrderDTO[];
  requests: DeskRequestDTO[];
  inventory: InventoryRowDTO[];
  kpis: {
    toPrepare: number;
    ready: number;
    pendingQuotes: number;
    outOfStock: number;
  };
};

export async function getPharmacyDesk(now = new Date()): Promise<PharmacyDesk> {
  const [orders, requests, inventory] = await Promise.all([
    prisma.pharmacyOrder.findMany({
      orderBy: { createdAt: "desc" },
      take: 60,
      include: { patient: { select: { user: { select: { name: true } } } } },
    }),
    prisma.specialRequest.findMany({
      orderBy: { createdAt: "desc" },
      take: 30,
      include: { patient: { select: { user: { select: { name: true } } } } },
    }),
    prisma.product.findMany({ orderBy: [{ active: "desc" }, { name: "asc" }] }),
  ]);

  // La receta adjunta se consulta aparte: solo las que de verdad se adjuntaron.
  const prescriptionIds = requests
    .map((r) => r.prescriptionDocId)
    .filter((id): id is string => Boolean(id));

  const prescriptions = prescriptionIds.length
    ? await prisma.prescription.findMany({
        where: { id: { in: prescriptionIds } },
        include: { professional: { include: { user: true } } },
      })
    : [];

  const prescriptionById = new Map(prescriptions.map((p) => [p.id, p]));

  const deskOrders = orders.map<DeskOrderDTO>((order) => {
    const status = order.status as PharmacyOrderStatus;
    const fulfillment = order.fulfillment as Fulfillment;
    const next = nextOrderStatus(status, fulfillment);
    return {
      id: order.id,
      folio: order.folio,
      patientName: order.patient.user.name,
      status,
      statusLabel: PHARMACY_ORDER_STATUS_LABEL[status],
      fulfillment,
      fulfillmentLabel: FULFILLMENT_LABEL[fulfillment],
      lines: parseOrderLines(order.lines),
      total: order.total,
      address: order.address,
      deliveryWindow: order.deliveryWindow,
      createdAtLabel: shortDateTime(order.createdAt),
      sinceLabel: sinceLabel(order.createdAt, now),
      nextStatus: next,
      nextLabel: next ? ADVANCE_LABEL[next] : null,
    };
  });

  const deskRequests = requests.map<DeskRequestDTO>((request) => {
    const prescription = request.prescriptionDocId
      ? prescriptionById.get(request.prescriptionDocId)
      : undefined;

    return {
      id: request.id,
      patientName: request.patient.user.name,
      description: request.description,
      qty: request.qty,
      urgency: request.urgency as Urgency,
      urgencyLabel: URGENCY_LABEL[request.urgency as Urgency],
      status: request.status as SpecialRequestStatus,
      createdAtLabel: shortDateTime(request.createdAt),
      sinceLabel: sinceLabel(request.createdAt, now),
      prescription: prescription
        ? {
            professionalName: `${prescription.professional.title} ${prescription.professional.user.name}`,
            issuedLabel: dayMonth(prescription.issuedAt),
            drugs: parsePrescriptionDrugs(prescription.items),
          }
        : null,
      quote:
        request.quotePrice !== null
          ? {
              price: request.quotePrice,
              availability: request.quoteAvailability ?? "",
              delivery: request.quoteDelivery ?? "",
              quotedBy: request.quotedBy,
            }
          : null,
    };
  });

  return {
    orders: deskOrders,
    requests: deskRequests,
    inventory: inventory.map((product) => {
      const category = product.category as ProductCategory;
      return {
        id: product.id,
        name: product.name,
        presentation: product.presentation,
        priceMXN: product.priceMXN,
        category,
        categoryLabel:
          PRODUCT_CATEGORY_LABEL[category] ?? PRODUCT_CATEGORY_LABEL.OTROS,
        requiresPrescription: product.requiresPrescription,
        stock: product.stock,
        active: product.active,
      };
    }),
    kpis: {
      toPrepare: deskOrders.filter(
        (o) => o.status === "PAID" || o.status === "PLACED",
      ).length,
      ready: deskOrders.filter(
        (o) =>
          o.status === "READY_FOR_PICKUP" || o.status === "OUT_FOR_DELIVERY",
      ).length,
      pendingQuotes: deskRequests.filter((r) => r.status === "SENT").length,
      outOfStock: inventory.filter((p) => p.active && p.stock === 0).length,
    },
  };
}
