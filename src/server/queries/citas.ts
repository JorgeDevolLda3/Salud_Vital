import "server-only";

import { prisma } from "@/lib/db";
import { dayKey, initialsOf } from "@/lib/format";
import { gatewayConfig } from "@/lib/payments";
import { cancellationNotice } from "@/lib/policies";
import { getSettings } from "@/server/queries/settings";
import type { AppointmentStatus, PaymentMode, Specialty } from "@/lib/enums";
import type { GatewayConfig } from "@/lib/stripe-browser";

/**
 * Cargadores de Mis citas y del asistente de Agendar (spec §7.2, §7.3).
 * Devuelven DTO planos (fechas en ISO) listos para componentes de cliente.
 */

// ------------------------------------------------------------- Mis citas

export type AppointmentDTO = {
  id: string;
  folio: string;
  serviceId: string;
  serviceName: string;
  specialty: Specialty;
  startsAt: string;
  endsAt: string;
  status: AppointmentStatus;
  paymentMode: PaymentMode;
  professionalId: string;
  professionalName: string;
  roomName: string | null;
  sessionNumber: number | null;
  sessionTotal: number | null;
  /** Suma de los pagos cobrados; sirve para el historial y el comprobante. */
  paidAmount: number;
  hasReceipt: boolean;
};

export type PatientAppointments = {
  upcoming: AppointmentDTO[];
  history: AppointmentDTO[];
  /** Claves YYYY-MM-DD con al menos una cita vigente, para la tira semanal. */
  daysWithAppointments: string[];
  /** La política de cancelación ya redactada, con los valores vigentes. */
  cancellationNotice: string;
};

const CLOSED_STATUSES: AppointmentStatus[] = ["COMPLETED", "NO_SHOW"];

export async function getPatientAppointments(
  patientId: string,
  now = new Date(),
): Promise<PatientAppointments> {
  const rows = await prisma.appointment.findMany({
    where: { patientId },
    orderBy: { startsAt: "asc" },
    include: {
      service: true,
      professional: { include: { user: true } },
      room: true,
      payments: true,
    },
  });

  const items = rows.map<AppointmentDTO>((a) => {
    const paidAmount = a.payments
      .filter((p) => p.status === "PAID")
      .reduce((sum, p) => sum + p.amount, 0);
    return {
      id: a.id,
      folio: a.folio,
      serviceId: a.serviceId,
      serviceName: a.service.name,
      specialty: a.service.specialty as Specialty,
      startsAt: a.startsAt.toISOString(),
      endsAt: a.endsAt.toISOString(),
      status: a.status as AppointmentStatus,
      paymentMode: a.paymentMode as PaymentMode,
      professionalId: a.professionalId,
      professionalName: `${a.professional.title} ${a.professional.user.name}`,
      roomName: a.room?.name ?? null,
      sessionNumber: a.sessionNumber,
      sessionTotal: a.sessionTotal,
      paidAmount,
      hasReceipt: paidAmount > 0,
    };
  });

  // "Próximas" conserva las canceladas futuras: la tarjeta se queda visible
  // en rojo al 60 % de opacidad (spec §7.2).
  const isUpcoming = (a: AppointmentDTO) =>
    new Date(a.endsAt).getTime() >= now.getTime() &&
    !CLOSED_STATUSES.includes(a.status);

  const upcoming = items.filter(isUpcoming);
  const history = items
    .filter((a) => !isUpcoming(a))
    .sort((a, b) => b.startsAt.localeCompare(a.startsAt));

  // Clave de día en la zona de la clínica, igual que la que usa la tira semanal.
  const daysWithAppointments = [
    ...new Set(
      items
        .filter((a) => a.status !== "CANCELLED")
        .map((a) => dayKey(new Date(a.startsAt))),
    ),
  ];

  const settings = await getSettings();

  return {
    upcoming,
    history,
    daysWithAppointments,
    cancellationNotice: cancellationNotice({
      windowHours: settings.cancellationWindowHours,
      policy: settings.lateCancellationPolicy,
      partialRate: settings.partialCreditPercent / 100,
    }),
  };
}

// -------------------------------------------------------------- Agendar

/** Segmento de URL por especialidad: `?servicio=nutricion` (spec §7.3). */
export const SERVICE_SLUG: Record<Specialty, string> = {
  FISIO: "fisioterapia",
  NUTRI: "nutricion",
  PSICO: "psicologia",
  MEDICINA: "medicina",
  ESPECIALIDADES: "especialidades",
  LABORATORIO: "laboratorio",
};

export type ServiceOption = {
  id: string;
  slug: string;
  specialty: Specialty;
  name: string;
  description: string;
  priceMXN: number;
  durationMin: number;
  requiresFasting: boolean;
};

export type ProfessionalOption = {
  id: string;
  specialty: Specialty;
  name: string;
  title: string;
  focus: string;
  initials: string;
  avatarColor: string;
};

export type BookingOptions = {
  services: ServiceOption[];
  professionals: ProfessionalOption[];
};

/** Orden de la cuadrícula del paso 1, igual que en la spec §7.3. */
const SERVICE_ORDER: Specialty[] = [
  "FISIO",
  "NUTRI",
  "PSICO",
  "MEDICINA",
  "ESPECIALIDADES",
  "LABORATORIO",
];

export async function getBookingOptions(): Promise<BookingOptions> {
  const [services, professionals] = await Promise.all([
    prisma.service.findMany({ where: { active: true } }),
    prisma.professional.findMany({
      include: { user: true },
      orderBy: { specialty: "asc" },
    }),
  ]);

  return {
    services: services
      .map((s) => ({
        id: s.id,
        slug: SERVICE_SLUG[s.specialty as Specialty],
        specialty: s.specialty as Specialty,
        name: s.name,
        description: s.description,
        priceMXN: s.priceMXN,
        durationMin: s.durationMin,
        requiresFasting: s.requiresFasting,
      }))
      .sort(
        (a, b) =>
          SERVICE_ORDER.indexOf(a.specialty) - SERVICE_ORDER.indexOf(b.specialty),
      ),
    professionals: professionals
      .filter((p) => p.user.active)
      .map((p) => ({
        id: p.id,
        specialty: p.specialty as Specialty,
        name: p.user.name,
        title: p.title,
        focus: p.subspecialty ?? p.bio ?? "",
        initials: p.user.initials || initialsOf(p.user.name),
        avatarColor: p.user.avatarColor,
      })),
  };
}

// --------------------------------------------------- Agenda del paso 2

export type SlotDTO = {
  /** "HH:MM" en la zona de la clínica. */
  label: string;
  startsAt: string;
  available: boolean;
  reason: string | null;
};

export type DayDTO = {
  dateISO: string;
  freeCount: number;
};

export type ScheduleResult = {
  days: DayDTO[];
  /** Día efectivamente consultado (el primero disponible si no se pidió uno). */
  dateISO: string;
  slots: SlotDTO[];
};

// ------------------------------------------------------------ Pago

export type SavedCard = {
  id: string;
  token: string;
  /** "VISA •••• 4821 · Vence 08/28" */
  label: string;
};

export type PaymentContext = {
  cards: SavedCard[];
  /** Saldo a favor disponible, en pesos. */
  creditTotal: number;
  /**
   * Qué pasarela está activa y su llave pública.
   *
   * Viaja con los datos de la pantalla en vez de por una variable
   * `NEXT_PUBLIC_`: así el navegador y el servidor no pueden discrepar sobre
   * qué pasarela está en uso, que es la clase de desacuerdo que termina
   * cobrando de verdad en una pantalla que se cree de prueba.
   */
  gateway: GatewayConfig;
};

export async function getPaymentContext(
  patientId: string,
): Promise<PaymentContext> {
  const [methods, credits] = await Promise.all([
    prisma.paymentMethod.findMany({
      where: { patientId },
      orderBy: { isDefault: "desc" },
    }),
    prisma.patientCredit.findMany({ where: { patientId, usedAt: null } }),
  ]);

  return {
    cards: methods.map((m) => ({
      id: m.id,
      token: m.token,
      label: `${m.brand} •••• ${m.last4} · Vence ${String(m.expMonth).padStart(2, "0")}/${String(m.expYear).slice(-2)}`,
    })),
    creditTotal: credits.reduce((sum, c) => sum + c.amount, 0),
    gateway: gatewayConfig(),
  };
}

// -------------------------------------------------------- Reagendar

export type RescheduleContext = {
  appointmentId: string;
  serviceId: string;
  professionalId: string;
  serviceName: string;
  currentStartsAt: string;
};

export async function getRescheduleContext(
  patientId: string,
  appointmentId: string,
): Promise<RescheduleContext | null> {
  const appointment = await prisma.appointment.findFirst({
    where: {
      id: appointmentId,
      patientId,
      status: { in: ["PENDING_CONFIRMATION", "CONFIRMED"] },
    },
    include: { service: true },
  });
  if (!appointment) return null;

  return {
    appointmentId: appointment.id,
    serviceId: appointment.serviceId,
    professionalId: appointment.professionalId,
    serviceName: appointment.service.name,
    currentStartsAt: appointment.startsAt.toISOString(),
  };
}
