"use server";

import { revalidatePath } from "next/cache";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUser, type SessionUser } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { publishAll } from "@/lib/events";
import { notifyPatient, notifyProfessional } from "@/lib/notify";
import { paymentProvider } from "@/lib/payments";
import { ensureGatewayCustomer } from "@/server/gateway";
import { resolveCancellation } from "@/lib/policies";
import { assertTransition, BLOCKING_STATUSES } from "@/lib/scheduling";
import { minutesInDay, money, shortDateTime, time, toHHMM } from "@/lib/format";
import { type Specialty } from "@/lib/enums";
import { getAvailability } from "@/server/availability";
import { getSettings } from "@/server/queries/settings";
import { parseCheckInToken, qrIsOpen } from "@/server/qr";

import { fail, type ActionResult, type PreparedPayment } from "@/server/types";

function nonce(): string {
  return randomBytes(12).toString("base64url");
}

async function nextFolio(): Promise<string> {
  const count = await prisma.appointment.count();
  return `C-${1030 + count}`;
}

function revalidatePatientViews() {
  revalidatePath("/app");
  revalidatePath("/app/citas");
  revalidatePath("/app/salud");
}

// ------------------------------------------------------------------ Agendar

const bookSchema = z.object({
  serviceId: z.string().min(1),
  professionalId: z.string().min(1),
  /** ISO del inicio elegido. */
  startsAt: z.string().min(1),
  paymentMode: z.enum(["ONLINE", "AT_DESK"]),
  paymentMethodId: z.string().optional(),
  /**
   * El cobro que `prepareAppointmentPayment` dejó aprobado. Obligatorio
   * cuando se paga en línea: aquí ya no se cobra nada, solo se comprueba.
   */
  paymentIntentId: z.string().optional(),
  applyCredit: z.boolean().optional(),
  referralId: z.string().optional(),
});

export type BookInput = z.infer<typeof bookSchema>;

/**
 * Qué se le cobra al paciente por esta cita, descontando el saldo a favor.
 *
 * Lo calculan por separado el paso que cobra y el paso que reserva, y los dos
 * tienen que llegar al mismo número: si no coinciden, la reserva se cae y el
 * dinero se devuelve. Por eso vive en una sola función.
 */
async function montosDeCita(
  patientId: string,
  priceMXN: number,
  applyCredit: boolean | undefined,
): Promise<{ creditToApply: number; creditIds: string[]; dueNow: number }> {
  let creditToApply = 0;
  const creditIds: string[] = [];

  if (applyCredit) {
    const credits = await prisma.patientCredit.findMany({
      where: { patientId, usedAt: null },
      orderBy: { createdAt: "asc" },
    });
    for (const credit of credits) {
      if (creditToApply >= priceMXN) break;
      creditToApply += credit.amount;
      creditIds.push(credit.id);
    }
    creditToApply = Math.min(creditToApply, priceMXN);
  }

  return { creditToApply, creditIds, dueNow: Math.max(0, priceMXN - creditToApply) };
}

const prepareSchema = z.object({
  serviceId: z.string().min(1),
  paymentMethodId: z.string().min(1),
  applyCredit: z.boolean().optional(),
});

export type PreparePaymentInput = z.infer<typeof prepareSchema>;

/**
 * Cobra la cita **antes** de reservarla (spec §6.1: pago en línea aprobado ⇒
 * cita confirmada).
 *
 * Es un paso aparte porque el banco puede pedir 3-D Secure, y eso solo lo
 * resuelve el navegador del paciente. El servidor crea el cobro, y si queda a
 * medias devuelve `requires_action` con lo que el navegador necesita para
 * terminarlo. Después, `bookAppointment` comprueba que haya quedado aprobado.
 */
export async function prepareAppointmentPayment(
  input: PreparePaymentInput,
): Promise<PreparedPayment> {
  const user = await requireUser();
  if (!user.patientId) {
    return { ok: false, error: "Solo los pacientes pueden agendar desde la app." };
  }

  const parsed = prepareSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Revisa los datos del pago." };

  const service = await prisma.service.findUnique({
    where: { id: parsed.data.serviceId },
  });
  if (!service || !service.active) {
    return { ok: false, error: "El servicio ya no está disponible." };
  }

  const method = await prisma.paymentMethod.findUnique({
    where: { id: parsed.data.paymentMethodId },
  });
  if (!method || method.patientId !== user.patientId) {
    return { ok: false, error: "No encontramos esa tarjeta." };
  }

  const { dueNow } = await montosDeCita(
    user.patientId,
    service.priceMXN,
    parsed.data.applyCredit,
  );
  if (dueNow <= 0) {
    return { ok: false, error: "Tu saldo a favor cubre la cita completa." };
  }

  const customerRef = await ensureGatewayCustomer(user.patientId);
  const intent = await paymentProvider().createIntent({
    amount: dueNow,
    description: `${service.name} · Salud Vital`,
    customerRef,
    methodRef: method.token,
    metadata: {
      patientId: user.patientId,
      serviceId: service.id,
      concepto: "cita",
    },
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

export async function bookAppointment(
  input: BookInput,
): Promise<ActionResult<{ appointmentId: string; folio: string }>> {
  const user = await requireUser();
  if (!user.patientId) return fail("Solo los pacientes pueden agendar desde la app.");

  const parsed = bookSchema.safeParse(input);
  if (!parsed.success) return fail("Revisa los datos de la cita.");
  const data = parsed.data;

  const service = await prisma.service.findUnique({ where: { id: data.serviceId } });
  if (!service || !service.active) return fail("El servicio ya no está disponible.");

  const startsAt = new Date(data.startsAt);
  if (Number.isNaN(startsAt.getTime())) return fail("El horario elegido no es válido.");
  const endsAt = new Date(startsAt.getTime() + service.durationMin * 60_000);

  // El horario debe seguir ofreciéndose y estar libre.
  const { roomByLabel, slots } = await getAvailability({
    serviceId: data.serviceId,
    professionalId: data.professionalId,
    date: startsAt,
  });
  // La etiqueta del horario es hora de pared de la clínica, no del servidor.
  const label = toHHMM(minutesInDay(startsAt));
  const slot = slots.find((s) => s.label === label);
  if (!slot?.available) {
    return fail("Ese horario acaba de ocuparse. Elige otro, por favor.");
  }
  const roomId = roomByLabel[label];

  // --- Saldo a favor
  const { creditToApply, creditIds, dueNow } = await montosDeCita(
    user.patientId,
    service.priceMXN,
    data.applyCredit,
  );

  /*
   * --- El cobro ya ocurrió, en `prepareAppointmentPayment`. Aquí solo se
   * comprueba contra la pasarela, porque el folio llegó por el navegador y
   * un folio no es una prueba de que alguien haya pagado.
   */
  let providerRef: string | null = null;
  if (data.paymentMode === "ONLINE" && dueNow > 0) {
    if (!data.paymentIntentId) return fail("Falta el pago de la cita.");

    const provider = paymentProvider();
    const cobro = await provider.retrieveIntent(data.paymentIntentId);

    if (cobro.status !== "authorized") {
      return fail(cobro.error ?? "El pago no se completó. Intenta de nuevo.");
    }
    /*
     * El folio llegó por el navegador, así que no prueba nada por sí mismo:
     * se comprueba contra la pasarela que el dinero apartado sea de este
     * paciente y por esta cantidad antes de cobrarlo.
     */
    if (cobro.metadata.patientId !== user.patientId) {
      return fail("Ese pago no corresponde a tu cuenta.");
    }
    if (cobro.amount !== dueNow) {
      await provider.cancelIntent(data.paymentIntentId);
      return fail("El importe del pago cambió. Vuelve a intentarlo.");
    }

    const cobrado = await provider.captureIntent(data.paymentIntentId);
    if (cobrado.status !== "succeeded") {
      return fail(cobrado.error ?? "No pudimos completar el cobro.");
    }
    providerRef = cobrado.providerRef;
  }

  // --- Reserva transaccional: vuelve a verificar el choque dentro de la tx
  try {
    const result = await prisma.$transaction(async (tx) => {
      const clash = await tx.appointment.findFirst({
        where: {
          status: { in: [...BLOCKING_STATUSES] },
          OR: [
            { professionalId: data.professionalId },
            ...(roomId ? [{ roomId }] : []),
          ],
          startsAt: { lt: endsAt },
          endsAt: { gt: startsAt },
        },
        select: { id: true },
      });
      if (clash) throw new Error("SLOT_TAKEN");

      const paidOnline = data.paymentMode === "ONLINE";
      const appointment = await tx.appointment.create({
        data: {
          folio: await nextFolio(),
          patientId: user.patientId!,
          professionalId: data.professionalId,
          serviceId: service.id,
          roomId: roomId ?? null,
          startsAt,
          endsAt,
          // Pago en línea aprobado ⇒ confirmada (spec §6.1).
          status: paidOnline ? "CONFIRMED" : "PENDING_CONFIRMATION",
          paymentMode: data.paymentMode,
          referralId: data.referralId ?? null,
          qrNonce: nonce(),
          createdById: user.id,
        },
      });

      if (creditIds.length > 0) {
        await tx.patientCredit.updateMany({
          where: { id: { in: creditIds } },
          data: { usedAt: new Date() },
        });
        await tx.payment.create({
          data: {
            appointmentId: appointment.id,
            amount: creditToApply,
            method: "CREDIT",
            provider: "internal",
            status: "PAID",
            reconciliationStatus: "RECONCILED",
            paidAt: new Date(),
          },
        });
      }

      if (dueNow > 0) {
        await tx.payment.create({
          data: {
            appointmentId: appointment.id,
            amount: dueNow,
            method: paidOnline ? "CARD_ONLINE" : "CASH",
            provider: paidOnline ? paymentProvider().name : "desk",
            providerRef,
            status: paidOnline ? "PAID" : "PENDING",
            reconciliationStatus: paidOnline ? "RECONCILED" : "TO_RECONCILE",
            paidAt: paidOnline ? new Date() : null,
          },
        });
      }

      if (data.referralId) {
        await tx.referral.update({
          where: { id: data.referralId },
          data: { status: "SCHEDULED" },
        });
      }

      return appointment;
    });

    await audit({
      actorId: user.id,
      action: "APPOINTMENT_BOOKED",
      entityType: "Appointment",
      entityId: result.id,
      detail: { serviceId: service.id, paymentMode: data.paymentMode, dueNow },
    });

    const professional = await prisma.professional.findUnique({
      where: { id: data.professionalId },
      select: { userId: true },
    });

    await notifyPatient(user.patientId, {
      type: "APPOINTMENT_BOOKED",
      title: "¡Cita agendada!",
      body: `${service.name} · ${shortDateTime(startsAt)}`,
      link: "/app/citas",
      channels: ["INAPP", "EMAIL"],
      externalBody: `Tu cita de ${service.name} quedó agendada para el ${shortDateTime(startsAt)}. Comprobante disponible en tu app.`,
    });

    publishAll(
      [
        `professional:${data.professionalId}`,
        ...(professional ? [`user:${professional.userId}` as const] : []),
        "ops",
      ],
      {
        type: "ops:activity",
        label: "Nueva cita agendada",
        detail: `${service.name} · ${shortDateTime(startsAt)}`,
        tone: "blue",
      },
    );

    revalidatePatientViews();
    revalidatePath("/pro");
    revalidatePath("/admin/operacion");

    return { ok: true, appointmentId: result.id, folio: result.folio };
  } catch (error) {
    if (providerRef) {
      // El lugar se perdió después de cobrar: devolvemos el dinero.
      await paymentProvider().refund(providerRef, dueNow);
    }
    if (error instanceof Error && error.message === "SLOT_TAKEN") {
      return fail("Ese horario acaba de ocuparse. Elige otro, por favor.");
    }
    console.error("[bookAppointment]", error);
    return fail("No pudimos agendar la cita. Intenta de nuevo.");
  }
}

// ---------------------------------------------------------------- Confirmar

export async function confirmAppointment(
  appointmentId: string,
): Promise<ActionResult> {
  const user = await requireUser();
  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    include: { service: true },
  });
  if (!appointment) return fail("No encontramos la cita.");
  if (!(await canManage(user, appointment.patientId))) {
    return fail("No puedes modificar esta cita.");
  }

  try {
    assertTransition(appointment.status as never, "CONFIRMED");
  } catch {
    return fail("Esta cita ya no se puede confirmar.");
  }

  await prisma.appointment.update({
    where: { id: appointmentId },
    data: { status: "CONFIRMED" },
  });

  await audit({
    actorId: user.id,
    action: "APPOINTMENT_CONFIRMED",
    entityType: "Appointment",
    entityId: appointmentId,
  });

  publishAll([`professional:${appointment.professionalId}`, "ops"], {
    type: "appointment:changed",
    appointmentId,
    status: "CONFIRMED",
  });

  revalidatePatientViews();
  revalidatePath("/pro");
  return { ok: true };
}

// ----------------------------------------------------------------- Cancelar

export async function cancelAppointment(
  appointmentId: string,
  reason?: string,
): Promise<ActionResult<{ message: string; creditAmount: number }>> {
  const user = await requireUser();
  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    include: { service: true, payments: true },
  });
  if (!appointment) return fail("No encontramos la cita.");
  if (!(await canManage(user, appointment.patientId))) {
    return fail("No puedes modificar esta cita.");
  }

  try {
    assertTransition(appointment.status as never, "CANCELLED");
  } catch {
    return fail("Esta cita ya no se puede cancelar.");
  }

  const paidAmount = appointment.payments
    .filter((p) => p.status === "PAID")
    .reduce((sum, p) => sum + p.amount, 0);

  // La ventana y la política las fija superadministración (spec §9.8); qué
  // sale de ahí lo sigue decidiendo la función pura de `policies.ts`.
  const settings = await getSettings();
  const outcome = resolveCancellation({
    startsAt: appointment.startsAt,
    paidAmount,
    policy: settings.lateCancellationPolicy,
    windowHours: settings.cancellationWindowHours,
    partialRate: settings.partialCreditPercent / 100,
  });

  await prisma.$transaction(async (tx) => {
    await tx.appointment.update({
      where: { id: appointmentId },
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
        cancelReason: reason ?? "Cancelada por el paciente",
      },
    });

    if (outcome.creditAmount > 0) {
      const sourcePayment = appointment.payments.find((p) => p.status === "PAID");
      await tx.patientCredit.create({
        data: {
          patientId: appointment.patientId,
          amount: outcome.creditAmount,
          sourcePaymentId: sourcePayment?.id ?? null,
          reason: `Cancelación de ${appointment.service.name}`,
        },
      });
      if (sourcePayment) {
        await tx.payment.update({
          where: { id: sourcePayment.id },
          data: { status: "CREDITED" },
        });
      }
    }

    // Un pago en recepción que nunca se cobró deja de estar pendiente.
    await tx.payment.updateMany({
      where: { appointmentId, status: "PENDING" },
      data: { status: "FAILED" },
    });
  });

  await audit({
    actorId: user.id,
    action: "APPOINTMENT_CANCELLED",
    entityType: "Appointment",
    entityId: appointmentId,
    detail: { creditAmount: outcome.creditAmount, early: outcome.early },
  });

  await notifyProfessional(appointment.professionalId, {
    type: "APPOINTMENT_CANCELLED",
    title: "Cita cancelada",
    body: `${appointment.service.name} · ${shortDateTime(appointment.startsAt)}`,
    link: "/pro",
  });

  await notifyPatient(appointment.patientId, {
    type: "APPOINTMENT_CANCELLED",
    title: "Cita cancelada",
    body: outcome.message,
    link: "/app/citas",
    channels: ["INAPP", "EMAIL"],
  });

  publishAll([`professional:${appointment.professionalId}`, "ops"], {
    type: "ops:activity",
    label: "Cita cancelada",
    detail: `${appointment.service.name} · ${time(appointment.startsAt)}`,
    tone: "red",
  });

  revalidatePatientViews();
  revalidatePath("/pro");
  revalidatePath("/admin/operacion");

  return {
    ok: true,
    message: outcome.message,
    creditAmount: outcome.creditAmount,
  };
}

// ---------------------------------------------------------------- Reagendar

export async function rescheduleAppointment(input: {
  appointmentId: string;
  startsAt: string;
}): Promise<ActionResult<{ message: string }>> {
  const user = await requireUser();
  const appointment = await prisma.appointment.findUnique({
    where: { id: input.appointmentId },
    include: { service: true },
  });
  if (!appointment) return fail("No encontramos la cita.");
  if (!(await canManage(user, appointment.patientId))) {
    return fail("No puedes modificar esta cita.");
  }
  if (!["PENDING_CONFIRMATION", "CONFIRMED"].includes(appointment.status)) {
    return fail("Esta cita ya no se puede reagendar.");
  }

  const startsAt = new Date(input.startsAt);
  if (Number.isNaN(startsAt.getTime())) return fail("El horario no es válido.");
  const endsAt = new Date(startsAt.getTime() + appointment.service.durationMin * 60_000);

  const { slots, roomByLabel } = await getAvailability({
    serviceId: appointment.serviceId,
    professionalId: appointment.professionalId,
    date: startsAt,
    excludeAppointmentId: appointment.id,
  });
  // La etiqueta del horario es hora de pared de la clínica, no del servidor.
  const label = toHHMM(minutesInDay(startsAt));
  if (!slots.find((s) => s.label === label)?.available) {
    return fail("Ese horario acaba de ocuparse. Elige otro, por favor.");
  }

  await prisma.$transaction(async (tx) => {
    const clash = await tx.appointment.findFirst({
      where: {
        id: { not: appointment.id },
        status: { in: [...BLOCKING_STATUSES] },
        professionalId: appointment.professionalId,
        startsAt: { lt: endsAt },
        endsAt: { gt: startsAt },
      },
      select: { id: true },
    });
    if (clash) throw new Error("SLOT_TAKEN");

    await tx.appointment.update({
      where: { id: appointment.id },
      data: {
        startsAt,
        endsAt,
        roomId: roomByLabel[label] ?? appointment.roomId,
        qrNonce: nonce(),
        qrUsedAt: null,
      },
    });
  });

  await audit({
    actorId: user.id,
    action: "APPOINTMENT_RESCHEDULED",
    entityType: "Appointment",
    entityId: appointment.id,
    detail: { from: appointment.startsAt, to: startsAt },
  });

  await notifyPatient(appointment.patientId, {
    type: "APPOINTMENT_RESCHEDULED",
    title: "Cita reagendada",
    body: `${appointment.service.name} · ${shortDateTime(startsAt)}`,
    link: "/app/citas",
    channels: ["INAPP", "EMAIL"],
  });

  revalidatePatientViews();
  revalidatePath("/pro");

  return { ok: true, message: `Cita reagendada para el ${shortDateTime(startsAt)}.` };
}

// ------------------------------------------------------------------ Llegada

export async function checkInByToken(
  token: string,
): Promise<ActionResult<{ summary: CheckInSummary }>> {
  const user = await requireUser();
  if (!user.roles.includes("RECEPTION") && !user.roles.includes("SUPERADMIN")) {
    return fail("Solo recepción puede registrar llegadas.");
  }

  const parsed = parseCheckInToken(token);
  if (!parsed.ok) return fail(parsed.error);

  const appointment = await prisma.appointment.findUnique({
    where: { id: parsed.appointmentId },
  });
  if (!appointment) return fail("No encontramos la cita del código.");
  if (appointment.qrNonce !== parsed.nonce) {
    return fail("Este código QR ya se usó. Pide uno nuevo en la app.");
  }

  return performCheckIn(appointment.id, "QR", user);
}

export async function checkInByFolio(
  folio: string,
): Promise<ActionResult<{ summary: CheckInSummary }>> {
  const user = await requireUser();
  if (!user.roles.includes("RECEPTION") && !user.roles.includes("SUPERADMIN")) {
    return fail("Solo recepción puede registrar llegadas.");
  }

  const clean = folio.trim().toUpperCase();
  const appointment = await prisma.appointment.findFirst({
    where: {
      OR: [{ folio: clean }, { patient: { folio: clean } }],
      status: { in: ["PENDING_CONFIRMATION", "CONFIRMED"] },
      startsAt: {
        gte: new Date(Date.now() - 4 * 3_600_000),
        lte: new Date(Date.now() + 8 * 3_600_000),
      },
    },
    orderBy: { startsAt: "asc" },
  });
  if (!appointment) {
    return fail("No encontramos una cita de hoy con ese folio.");
  }

  return performCheckIn(appointment.id, "MANUAL", user);
}

export type CheckInSummary = {
  patientName: string;
  patientFolio: string;
  appointmentFolio: string;
  serviceName: string;
  specialty: Specialty;
  professionalName: string;
  roomName: string | null;
  startsAt: string;
  mustPay: boolean;
  amountDue: number;
};

async function performCheckIn(
  appointmentId: string,
  method: "QR" | "MANUAL",
  user: SessionUser,
): Promise<ActionResult<{ summary: CheckInSummary }>> {
  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    include: {
      patient: { include: { user: true } },
      professional: { include: { user: true } },
      service: true,
      room: true,
      payments: true,
    },
  });
  if (!appointment) return fail("No encontramos la cita.");

  if (appointment.status === "CHECKED_IN") {
    return fail("Esta llegada ya estaba registrada.");
  }
  if (!qrIsOpen(appointment.startsAt, appointment.endsAt) && method === "QR") {
    return fail("El código QR está fuera de su ventana de validez.");
  }

  // Pasar por CONFIRMED si venía pendiente, para respetar la máquina de estados.
  const from = appointment.status as never;
  if (appointment.status === "PENDING_CONFIRMATION") {
    assertTransition(from, "CONFIRMED");
  }
  try {
    assertTransition("CONFIRMED" as never, "CHECKED_IN");
  } catch {
    return fail("Esta cita ya no admite registro de llegada.");
  }

  await prisma.appointment.update({
    where: { id: appointmentId },
    data: {
      status: "CHECKED_IN",
      checkInAt: new Date(),
      checkInMethod: method,
      qrUsedAt: method === "QR" ? new Date() : null,
      // Rotamos el nonce: el QR es de un solo uso.
      qrNonce: nonce(),
    },
  });

  const amountDue = appointment.payments
    .filter((p) => p.status === "PENDING")
    .reduce((sum, p) => sum + p.amount, 0);

  await audit({
    actorId: user.id,
    action: "APPOINTMENT_CHECKED_IN",
    entityType: "Appointment",
    entityId: appointmentId,
    detail: { method },
  });

  publishAll(
    [
      `patient:${appointment.patientId}`,
      `user:${appointment.patient.userId}`,
      `professional:${appointment.professionalId}`,
      `user:${appointment.professional.userId}`,
      "ops",
    ],
    {
      type: "checkin",
      appointmentId,
      patientId: appointment.patientId,
      roomName: appointment.room?.name ?? null,
    },
  );

  publishAll(["ops"], {
    type: "ops:activity",
    label: `Llegada por ${method === "QR" ? "QR" : "mostrador"}`,
    detail: `${appointment.patient.user.name} · ${appointment.service.name}`,
    tone: "green",
  });

  revalidatePath("/pro");
  revalidatePath("/admin/recepcion");
  revalidatePath("/admin/operacion");
  revalidatePath("/app");

  return {
    ok: true,
    summary: {
      patientName: appointment.patient.user.name,
      patientFolio: appointment.patient.folio,
      appointmentFolio: appointment.folio,
      serviceName: appointment.service.name,
      specialty: appointment.service.specialty as Specialty,
      professionalName: `${appointment.professional.title} ${appointment.professional.user.name}`,
      roomName: appointment.room?.name ?? null,
      startsAt: appointment.startsAt.toISOString(),
      mustPay: amountDue > 0,
      amountDue,
    },
  };
}

// --------------------------------------------------- Consulta (profesional)

export async function startConsultation(
  appointmentId: string,
): Promise<ActionResult> {
  const user = await requireUser();
  if (!user.professional) return fail("Solo el profesional puede iniciar la consulta.");

  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
  });
  if (!appointment) return fail("No encontramos la cita.");
  if (appointment.professionalId !== user.professional.id) {
    return fail("Esta cita no está en tu agenda.");
  }

  try {
    assertTransition(appointment.status as never, "IN_CONSULTATION");
  } catch {
    return fail("El paciente todavía no registra su llegada.");
  }

  await prisma.appointment.update({
    where: { id: appointmentId },
    data: { status: "IN_CONSULTATION" },
  });

  publishAll(["ops", `professional:${appointment.professionalId}`], {
    type: "appointment:changed",
    appointmentId,
    status: "IN_CONSULTATION",
  });

  revalidatePath("/pro");
  revalidatePath("/admin/consultorios");
  return { ok: true };
}

export async function completeAppointment(
  appointmentId: string,
): Promise<ActionResult> {
  const user = await requireUser();
  if (!user.professional) return fail("Solo el profesional puede cerrar la consulta.");

  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
  });
  if (!appointment) return fail("No encontramos la cita.");
  if (appointment.professionalId !== user.professional.id) {
    return fail("Esta cita no está en tu agenda.");
  }

  try {
    assertTransition(appointment.status as never, "COMPLETED");
  } catch {
    return fail("Esta cita no se puede marcar como atendida.");
  }

  await prisma.appointment.update({
    where: { id: appointmentId },
    data: { status: "COMPLETED" },
  });

  await audit({
    actorId: user.id,
    action: "APPOINTMENT_COMPLETED",
    entityType: "Appointment",
    entityId: appointmentId,
  });

  publishAll(["ops"], {
    type: "appointment:changed",
    appointmentId,
    status: "COMPLETED",
  });

  revalidatePath("/pro");
  return { ok: true };
}

export async function markNoShow(appointmentId: string): Promise<ActionResult> {
  const user = await requireUser();
  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
  });
  if (!appointment) return fail("No encontramos la cita.");

  const isOwner =
    user.professional?.id === appointment.professionalId ||
    user.roles.includes("RECEPTION") ||
    user.roles.includes("SUPERADMIN");
  if (!isOwner) return fail("No puedes modificar esta cita.");

  try {
    assertTransition(appointment.status as never, "NO_SHOW");
  } catch {
    return fail("Esta cita no se puede marcar como inasistencia.");
  }

  await prisma.appointment.update({
    where: { id: appointmentId },
    data: { status: "NO_SHOW" },
  });

  await audit({
    actorId: user.id,
    action: "APPOINTMENT_NO_SHOW",
    entityType: "Appointment",
    entityId: appointmentId,
  });

  revalidatePath("/pro");
  revalidatePath("/admin/operacion");
  return { ok: true };
}

// ------------------------------------------------------- Cobro en recepción

export async function recordDeskPayment(input: {
  appointmentId: string;
  method: "CASH" | "TERMINAL";
}): Promise<ActionResult<{ amount: number }>> {
  const user = await requireUser();
  if (!user.roles.includes("RECEPTION") && !user.roles.includes("SUPERADMIN")) {
    return fail("Solo recepción puede registrar cobros.");
  }

  const pending = await prisma.payment.findFirst({
    where: { appointmentId: input.appointmentId, status: "PENDING" },
  });
  if (!pending) return fail("Esta cita no tiene cobros pendientes.");

  await prisma.payment.update({
    where: { id: pending.id },
    data: {
      status: "PAID",
      method: input.method,
      paidAt: new Date(),
      cashierId: user.id,
      reconciliationStatus: "COLLECTED",
    },
  });

  const appointment = await prisma.appointment.findUnique({
    where: { id: input.appointmentId },
    include: { patient: { include: { user: true } }, service: true },
  });

  await audit({
    actorId: user.id,
    action: "DESK_PAYMENT_RECORDED",
    entityType: "Payment",
    entityId: pending.id,
    detail: { amount: pending.amount, method: input.method },
  });

  if (appointment) {
    await notifyPatient(appointment.patientId, {
      type: "PAYMENT_RECEIVED",
      title: "Pago registrado",
      body: `${money(pending.amount)} · ${appointment.service.name}`,
      link: "/app/citas",
      channels: ["INAPP", "EMAIL"],
    });

    publishAll(["ops"], {
      type: "ops:activity",
      label: "Pago en recepción",
      detail: `${appointment.patient.user.name} · ${money(pending.amount)}`,
      tone: "navy",
    });
  }

  revalidatePath("/admin/recepcion");
  revalidatePath("/admin/finanzas");
  revalidatePath("/admin/operacion");

  return { ok: true, amount: pending.amount };
}

// ----------------------------------------------------------------- Ayudantes

async function canManage(user: SessionUser, patientId: string): Promise<boolean> {
  if (user.patientId === patientId) return true;
  if (user.roles.includes("RECEPTION") || user.roles.includes("SUPERADMIN")) {
    return true;
  }
  return false;
}

/** Marca como NO_SHOW las citas vencidas sin check-in (tarea programada). */
export async function sweepNoShows(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - 30 * 60_000);
  const stale = await prisma.appointment.findMany({
    where: {
      status: { in: ["PENDING_CONFIRMATION", "CONFIRMED"] },
      endsAt: { lt: cutoff },
    },
    select: { id: true },
  });
  if (stale.length === 0) return 0;
  await prisma.appointment.updateMany({
    where: { id: { in: stale.map((a) => a.id) } },
    data: { status: "NO_SHOW" },
  });
  return stale.length;
}

/** Recordatorio de 24 h para confirmar asistencia (spec §6.1). */
export async function sendDayBeforeReminders(now = new Date()): Promise<number> {
  const from = new Date(now.getTime() + 23 * 3_600_000);
  const to = new Date(now.getTime() + 25 * 3_600_000);

  const pending = await prisma.appointment.findMany({
    where: {
      status: "PENDING_CONFIRMATION",
      startsAt: { gte: from, lte: to },
      reminderSentAt: null,
    },
    include: { service: true },
  });

  for (const appointment of pending) {
    await notifyPatient(appointment.patientId, {
      type: "APPOINTMENT_REMINDER",
      title: "Confirma tu asistencia",
      body: `${appointment.service.name} · mañana ${time(appointment.startsAt)}`,
      link: "/app/citas",
      channels: ["INAPP", "PUSH", "EMAIL", "WHATSAPP"],
      externalBody:
        "Tienes una cita mañana en Salud Vital. Entra a tu app para confirmar tu asistencia.",
    });
    await prisma.appointment.update({
      where: { id: appointment.id },
      data: { reminderSentAt: new Date() },
    });
  }

  return pending.length;
}
