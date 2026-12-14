"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { randomBytes } from "node:crypto";
import { z } from "zod";

import { prisma } from "@/lib/db";
import { requireUser, type SessionUser } from "@/lib/auth";
import { actorOf } from "@/lib/access";
import { audit } from "@/lib/audit";
import { publishAll } from "@/lib/events";
import { notifyPatient } from "@/lib/notify";
import { paymentProvider } from "@/lib/payments";
import { can } from "@/lib/permissions";
import { BLOCKING_STATUSES } from "@/lib/scheduling";
import { minutesInDay, money, shortDateTime, time, toHHMM } from "@/lib/format";
import { getAvailability } from "@/server/availability";
import { recordDeskPayment } from "@/server/actions/appointments";
import {
  BRANCH_COOKIE,
  dateFromKey,
  periodRange,
  searchPatients,
  type AdminArea,
  type PatientOption,
  type Period,
} from "@/server/queries/admin";
import { fail, type ActionResult } from "@/server/types";

/**
 * Acciones del panel administrativo (spec §9, §10).
 *
 * Todas verifican el permiso en el servidor con `can()` y dejan bitácora.
 * Ninguna toca contenido clínico: solo citas, pagos y ocupación
 * (spec §4.2 regla 7).
 */

// ------------------------------------------------------------ Autorización

/** Permite si el usuario puede escribir en alguna de las áreas indicadas. */
async function requireAdminWrite(
  areas: AdminArea[],
): Promise<SessionUser | { error: string }> {
  const user = await requireUser();
  const actor = actorOf(user);
  const allowed = areas.some(
    (area) => can(actor, "admin:write", { type: "admin", area }).allowed,
  );
  if (!allowed) {
    return { error: "No tienes permiso para esta acción del panel." };
  }
  return user;
}

function isDenied(value: unknown): value is { error: string } {
  return typeof value === "object" && value !== null && "error" in value;
}

function nonce(): string {
  return randomBytes(12).toString("base64url");
}

// ------------------------------------------------------------- Sucursal

export async function selectBranch(branchId: string): Promise<ActionResult> {
  const user = await requireUser();
  const branch = await prisma.branch.findUnique({ where: { id: branchId } });
  if (!branch) return fail("No encontramos esa sucursal.");
  if (user.branchIds.length > 0 && !user.branchIds.includes(branchId)) {
    return fail("No tienes acceso a esa sucursal.");
  }

  const jar = await cookies();
  jar.set(BRANCH_COOKIE, branchId, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 180,
  });

  revalidatePath("/admin", "layout");
  return { ok: true };
}

// ------------------------------------------------------------- Finanzas

export async function reconcilePayment(
  paymentId: string,
): Promise<ActionResult> {
  const user = await requireAdminWrite(["finanzas"]);
  if (isDenied(user)) return fail(user.error);

  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment) return fail("No encontramos el movimiento.");
  if (payment.status !== "PAID") {
    return fail("Solo se concilian movimientos ya cobrados.");
  }
  if (payment.reconciliationStatus === "RECONCILED") {
    return fail("Este movimiento ya estaba conciliado.");
  }

  await prisma.payment.update({
    where: { id: paymentId },
    data: { reconciliationStatus: "RECONCILED" },
  });

  await audit({
    actorId: user.id,
    action: "PAYMENT_RECONCILED",
    entityType: "Payment",
    entityId: paymentId,
    detail: { amount: payment.amount, method: payment.method },
  });

  revalidatePath("/admin/finanzas");
  return { ok: true };
}

/** Conciliación del periodo completo contra el proveedor (spec §9.2). */
export async function reconcilePeriod(
  period: Period,
): Promise<ActionResult<{ count: number }>> {
  const user = await requireAdminWrite(["finanzas"]);
  if (isDenied(user)) return fail(user.error);

  const range = periodRange(period);
  const pending = await prisma.payment.findMany({
    where: {
      status: "PAID",
      reconciliationStatus: { not: "RECONCILED" },
      paidAt: { gte: range.from, lte: range.to },
    },
    select: { id: true, provider: true, providerRef: true },
  });
  if (pending.length === 0) {
    return fail("No hay movimientos por conciliar en este periodo.");
  }

  /*
   * Conciliar es contrastar contra el banco, no sellar en bloque (spec §9.2).
   * De la pasarela se marca solo lo que ella da por liquidado; lo cobrado en
   * mostrador —efectivo, terminal, saldo a favor— lo concilia la caja, que
   * es donde está el dinero.
   */
  const provider = paymentProvider();
  const liquidados = new Set(await provider.listSettled(range.from, range.to));

  const conciliables =
    provider.name === "mock"
      ? pending
      : pending.filter(
          (p) =>
            p.provider !== provider.name ||
            (p.providerRef !== null && liquidados.has(p.providerRef)),
        );

  if (conciliables.length === 0) {
    return fail(
      "La pasarela todavía no liquida los cobros de este periodo. Vuelve a intentarlo en unos días.",
    );
  }

  await prisma.payment.updateMany({
    where: { id: { in: conciliables.map((p) => p.id) } },
    data: { reconciliationStatus: "RECONCILED" },
  });

  await audit({
    actorId: user.id,
    action: "PAYMENTS_RECONCILED_BULK",
    entityType: "Payment",
    detail: { period, count: conciliables.length },
  });

  revalidatePath("/admin/finanzas");
  return { ok: true, count: conciliables.length };
}

export async function refundPayment(
  paymentId: string,
): Promise<ActionResult<{ amount: number }>> {
  const user = await requireAdminWrite(["finanzas"]);
  if (isDenied(user)) return fail(user.error);

  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: { appointment: { select: { patientId: true, serviceId: true } } },
  });
  if (!payment) return fail("No encontramos el movimiento.");
  if (payment.status !== "PAID") {
    return fail("Solo se reembolsan movimientos cobrados.");
  }

  if (payment.providerRef) {
    const result = await paymentProvider().refund(
      payment.providerRef,
      payment.amount,
    );
    if (!result.ok) return fail("El proveedor rechazó el reembolso.");
  }

  await prisma.payment.update({
    where: { id: paymentId },
    data: { status: "REFUNDED" },
  });

  await audit({
    actorId: user.id,
    action: "PAYMENT_REFUNDED",
    entityType: "Payment",
    entityId: paymentId,
    detail: { amount: payment.amount, method: payment.method },
  });

  if (payment.appointment) {
    await notifyPatient(payment.appointment.patientId, {
      type: "PAYMENT_REFUNDED",
      title: "Reembolso aplicado",
      body: `${money(payment.amount)} de tu pago fueron reembolsados.`,
      link: "/app/citas",
      channels: ["INAPP", "EMAIL"],
    });
  }

  publishAll(["ops"], {
    type: "ops:activity",
    label: "Reembolso aplicado",
    detail: money(payment.amount),
    tone: "orange",
  });

  revalidatePath("/admin/finanzas");
  return { ok: true, amount: payment.amount };
}

// ---------------------------------------------------------- Consultorios

const roomStatusSchema = z.object({
  roomId: z.string().min(1),
  status: z.enum(["AVAILABLE", "MAINTENANCE"]),
});

export async function setRoomStatus(input: {
  roomId: string;
  status: "AVAILABLE" | "MAINTENANCE";
}): Promise<ActionResult> {
  const user = await requireAdminWrite(["consultorios"]);
  if (isDenied(user)) return fail(user.error);

  const parsed = roomStatusSchema.safeParse(input);
  if (!parsed.success) return fail("Revisa los datos del espacio.");

  const room = await prisma.room.findUnique({
    where: { id: parsed.data.roomId },
  });
  if (!room) return fail("No encontramos el espacio.");

  await prisma.room.update({
    where: { id: room.id },
    data: { manualStatus: parsed.data.status },
  });

  await audit({
    actorId: user.id,
    action: "ROOM_STATUS_CHANGED",
    entityType: "Room",
    entityId: room.id,
    detail: { from: room.manualStatus, to: parsed.data.status },
  });

  publishAll(["ops"], {
    type: "ops:activity",
    label:
      parsed.data.status === "MAINTENANCE"
        ? "Espacio en limpieza o mantenimiento"
        : "Espacio disponible de nuevo",
    detail: `${room.code} · ${room.name}`,
    tone: parsed.data.status === "MAINTENANCE" ? "orange" : "green",
  });

  revalidatePath("/admin/consultorios");
  return { ok: true };
}

// ------------------------------------------------------------- Recepción

/**
 * Cobro en recepción a partir del folio de la cita (spec §9.5).
 *
 * El resumen que devuelve el check-in trae el folio legible, no el id, así
 * que esta acción lo resuelve y delega en `recordDeskPayment`.
 */
export async function recordDeskPaymentByFolio(input: {
  appointmentFolio: string;
  method: "CASH" | "TERMINAL";
}): Promise<ActionResult<{ amount: number; appointmentId: string }>> {
  const user = await requireAdminWrite(["recepcion"]);
  if (isDenied(user)) return fail(user.error);

  const appointment = await prisma.appointment.findUnique({
    where: { folio: input.appointmentFolio.trim().toUpperCase() },
    select: { id: true },
  });
  if (!appointment) return fail("No encontramos la cita de ese folio.");

  const result = await recordDeskPayment({
    appointmentId: appointment.id,
    method: input.method,
  });
  if (!result.ok) return result;

  return { ok: true, amount: result.amount, appointmentId: appointment.id };
}

// ------------------------------------------------- Agenda desde mostrador

export async function findPatients(
  query: string,
): Promise<ActionResult<{ patients: PatientOption[] }>> {
  const user = await requireAdminWrite(["recepcion", "consultorios"]);
  if (isDenied(user)) return fail(user.error);
  return { ok: true, patients: await searchPatients(query) };
}

export type DeskSlot = { label: string; startsAt: string; available: boolean };

export async function getDeskSlots(input: {
  serviceId: string;
  professionalId: string;
  dateKey: string;
  excludeAppointmentId?: string;
}): Promise<ActionResult<{ slots: DeskSlot[] }>> {
  const user = await requireAdminWrite(["recepcion", "consultorios"]);
  if (isDenied(user)) return fail(user.error);

  const date = dateFromKey(input.dateKey);
  const { slots } = await getAvailability({
    serviceId: input.serviceId,
    professionalId: input.professionalId,
    date,
    excludeAppointmentId: input.excludeAppointmentId,
  });

  return {
    ok: true,
    slots: slots.map((s) => ({
      label: s.label,
      startsAt: s.startsAt.toISOString(),
      available: s.available,
    })),
  };
}

const deskBookSchema = z.object({
  patientId: z.string().min(1),
  serviceId: z.string().min(1),
  professionalId: z.string().min(1),
  startsAt: z.string().min(1),
  /** Cómo se resuelve el cobro en el mostrador. */
  payment: z.enum(["AT_DESK", "CASH", "TERMINAL"]),
  roomId: z.string().optional(),
});

export type DeskBookInput = z.infer<typeof deskBookSchema>;

/**
 * Agendar en nombre del paciente (spec §9.5). Queda registrado quién lo hizo
 * en `Appointment.createdById` y en la bitácora.
 */
export async function deskBookAppointment(
  input: DeskBookInput,
): Promise<ActionResult<{ appointmentId: string; folio: string }>> {
  const user = await requireAdminWrite(["recepcion", "consultorios"]);
  if (isDenied(user)) return fail(user.error);

  const parsed = deskBookSchema.safeParse(input);
  if (!parsed.success) return fail("Revisa los datos de la cita.");
  const data = parsed.data;

  const [patient, service] = await Promise.all([
    prisma.patient.findUnique({
      where: { id: data.patientId },
      select: { id: true, folio: true, user: { select: { name: true } } },
    }),
    prisma.service.findUnique({ where: { id: data.serviceId } }),
  ]);
  if (!patient) return fail("No encontramos al paciente.");
  if (!service || !service.active) return fail("El servicio ya no está disponible.");

  const startsAt = new Date(data.startsAt);
  if (Number.isNaN(startsAt.getTime())) return fail("El horario no es válido.");
  const endsAt = new Date(startsAt.getTime() + service.durationMin * 60_000);

  const { slots, roomByLabel } = await getAvailability({
    serviceId: data.serviceId,
    professionalId: data.professionalId,
    date: startsAt,
  });
  const label = toHHMM(minutesInDay(startsAt));
  if (!slots.find((s) => s.label === label)?.available) {
    return fail("Ese horario acaba de ocuparse. Elige otro, por favor.");
  }

  // El espacio preseleccionado solo se respeta si es del tipo correcto y libre.
  let roomId = roomByLabel[label] ?? null;
  if (data.roomId) {
    const room = await prisma.room.findUnique({ where: { id: data.roomId } });
    if (!room) return fail("No encontramos el espacio elegido.");
    if (room.kind !== service.roomKind) {
      return fail(`${room.name} no es un espacio para ${service.name}.`);
    }
    if (room.manualStatus !== "AVAILABLE") {
      return fail(`${room.name} está en limpieza o mantenimiento.`);
    }
    roomId = room.id;
  }

  const paidNow = data.payment !== "AT_DESK";
  const folio = `C-${1030 + (await prisma.appointment.count())}`;

  try {
    const appointment = await prisma.$transaction(async (tx) => {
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

      const created = await tx.appointment.create({
        data: {
          folio,
          patientId: patient.id,
          professionalId: data.professionalId,
          serviceId: service.id,
          roomId,
          startsAt,
          endsAt,
          status: paidNow ? "CONFIRMED" : "PENDING_CONFIRMATION",
          paymentMode: "AT_DESK",
          qrNonce: nonce(),
          createdById: user.id,
        },
      });

      await tx.payment.create({
        data: {
          appointmentId: created.id,
          amount: service.priceMXN,
          method: paidNow ? data.payment : "CASH",
          provider: "desk",
          status: paidNow ? "PAID" : "PENDING",
          reconciliationStatus: paidNow ? "COLLECTED" : "TO_RECONCILE",
          paidAt: paidNow ? new Date() : null,
          cashierId: paidNow ? user.id : null,
        },
      });

      return created;
    });

    await audit({
      actorId: user.id,
      action: "APPOINTMENT_BOOKED_AT_DESK",
      entityType: "Appointment",
      entityId: appointment.id,
      detail: {
        onBehalfOfPatientId: patient.id,
        serviceId: service.id,
        payment: data.payment,
      },
    });

    await notifyPatient(patient.id, {
      type: "APPOINTMENT_BOOKED",
      title: "¡Cita agendada!",
      body: `${service.name} · ${shortDateTime(startsAt)}`,
      link: "/app/citas",
      channels: ["INAPP", "EMAIL"],
      externalBody: `Recepción agendó tu cita de ${service.name} para el ${shortDateTime(startsAt)}. Consulta los detalles en tu app.`,
    });

    publishAll([`professional:${data.professionalId}`, "ops"], {
      type: "ops:activity",
      label: "Cita agendada en recepción",
      detail: `${patient.user.name} · ${service.name} · ${shortDateTime(startsAt)}`,
      tone: "blue",
    });

    revalidatePath("/admin/recepcion");
    revalidatePath("/admin/consultorios");
    revalidatePath("/admin/operacion");
    revalidatePath("/admin/finanzas");
    revalidatePath("/pro");
    revalidatePath("/app/citas");

    return { ok: true, appointmentId: appointment.id, folio: appointment.folio };
  } catch (error) {
    if (error instanceof Error && error.message === "SLOT_TAKEN") {
      return fail("Ese horario acaba de ocuparse. Elige otro, por favor.");
    }
    console.error("[deskBookAppointment]", error);
    return fail("No pudimos agendar la cita. Intenta de nuevo.");
  }
}

/** Mueve una cita a otro espacio sin cambiar la hora (spec §9.3). */
export async function assignRoom(input: {
  appointmentId: string;
  roomId: string;
}): Promise<ActionResult> {
  const user = await requireAdminWrite(["consultorios"]);
  if (isDenied(user)) return fail(user.error);

  const [appointment, room] = await Promise.all([
    prisma.appointment.findUnique({
      where: { id: input.appointmentId },
      include: { service: true },
    }),
    prisma.room.findUnique({ where: { id: input.roomId } }),
  ]);
  if (!appointment) return fail("No encontramos la cita.");
  if (!room) return fail("No encontramos el espacio.");
  if (room.kind !== appointment.service.roomKind) {
    return fail(`${room.name} no es un espacio para ${appointment.service.name}.`);
  }

  const clash = await prisma.appointment.findFirst({
    where: {
      id: { not: appointment.id },
      roomId: room.id,
      status: { in: [...BLOCKING_STATUSES] },
      startsAt: { lt: appointment.endsAt },
      endsAt: { gt: appointment.startsAt },
    },
    select: { id: true },
  });
  if (clash) {
    return fail(`${room.name} ya está ocupado a las ${time(appointment.startsAt)}.`);
  }

  await prisma.appointment.update({
    where: { id: appointment.id },
    data: { roomId: room.id },
  });

  await audit({
    actorId: user.id,
    action: "APPOINTMENT_ROOM_CHANGED",
    entityType: "Appointment",
    entityId: appointment.id,
    detail: { from: appointment.roomId, to: room.id },
  });

  revalidatePath("/admin/consultorios");
  revalidatePath("/admin/recepcion");
  return { ok: true };
}
