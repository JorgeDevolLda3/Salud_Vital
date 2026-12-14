"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { prisma } from "@/lib/db";
import { destroySession, requirePatient } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { initialsOf } from "@/lib/format";
import { parseSharedItems } from "@/lib/access";
import { paymentProvider } from "@/lib/payments";
import { ensureGatewayCustomer } from "@/server/gateway";
import { fail, type ActionResult } from "@/server/types";

/**
 * Perfil del paciente (spec §7.12) y derechos ARCO (spec §13).
 *
 * Todas las acciones resuelven el paciente desde la sesión con
 * `requirePatient()`: nunca aceptan un `patientId` del cliente.
 */

// --------------------------------------------------------- Datos personales

const profileSchema = z.object({
  name: z.string().trim().min(3, "Escribe tu nombre completo."),
  phone: z
    .string()
    .trim()
    .transform((v) => v.replace(/\D/g, ""))
    .refine((v) => v.length === 0 || v.length === 10, {
      message: "El teléfono debe tener 10 dígitos.",
    }),
  allergies: z.string().trim().max(300, "Resume tus alergias en 300 caracteres."),
  address: z.string().trim().max(200, "La dirección es demasiado larga."),
  emergencyContact: z
    .string()
    .trim()
    .max(160, "El contacto de emergencia es demasiado largo."),
});

export type ProfileInput = z.infer<typeof profileSchema>;

export async function updateProfile(
  input: ProfileInput,
): Promise<ActionResult<{ message: string }>> {
  const { user, patientId } = await requirePatient();

  const parsed = profileSchema.safeParse(input);
  if (!parsed.success) {
    return fail(parsed.error.issues[0]?.message ?? "Revisa los datos.");
  }
  const data = parsed.data;

  await prisma.user.update({
    where: { id: user.id },
    data: {
      name: data.name,
      initials: initialsOf(data.name),
      phone: data.phone.length === 10 ? data.phone : null,
    },
  });

  await prisma.patient.update({
    where: { id: patientId },
    data: {
      // Dejamos el valor por defecto para que el expediente nunca quede en blanco.
      allergies: data.allergies || "Sin alergias conocidas",
      address: data.address || null,
      emergencyContact: data.emergencyContact || null,
    },
  });

  await audit({
    actorId: user.id,
    action: "PROFILE_UPDATED",
    entityType: "Patient",
    entityId: patientId,
    detail: { fields: Object.keys(data) },
  });

  revalidatePath("/app/perfil");

  return { ok: true, message: "Guardamos tus datos." };
}

// -------------------------------------------------------- Métodos de pago

/**
 * Nunca guardamos el número completo: la pasarela devolvería un token y
 * nosotros solo conservamos marca y últimos 4 dígitos (spec §13).
 */
const cardSchema = z.object({
  number: z
    .string()
    .transform((v) => v.replace(/\D/g, ""))
    .refine((v) => v.length >= 13 && v.length <= 19, {
      message: "El número de tarjeta debe tener entre 13 y 19 dígitos.",
    }),
  expMonth: z.coerce.number().int().min(1, "Mes inválido.").max(12, "Mes inválido."),
  expYear: z.coerce
    .number()
    .int()
    .min(2026, "El año de vencimiento ya pasó.")
    .max(2060, "Año inválido."),
  makeDefault: z.boolean().optional(),
});

export type CardInput = z.input<typeof cardSchema>;

function brandOf(number: string): string {
  if (/^4/.test(number)) return "VISA";
  if (/^(5[1-5]|2[2-7])/.test(number)) return "MASTERCARD";
  if (/^3[47]/.test(number)) return "AMEX";
  if (/^(36|38|30[0-5])/.test(number)) return "DINERS";
  if (/^6(011|5)/.test(number)) return "DISCOVER";
  return "TARJETA";
}

/** Algoritmo de Luhn: evita guardar números con errores de captura. */
function luhnValid(number: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = number.length - 1; i >= 0; i--) {
    let digit = Number(number[i]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * Alta de tarjeta **solo con la pasarela simulada**.
 *
 * Esta acción recibe el número completo, y con una pasarela de verdad eso es
 * justo lo que no debe pasar: obliga a la clínica a cumplir PCI-DSS sobre su
 * propio servidor. Con Stripe el número va del navegador a la pasarela sin
 * escala, por `startCardSetup` y `finishCardSetup`. Aquí se rechaza en vez de
 * dejar el camino abierto "por si acaso": un camino abierto se acaba usando.
 */
export async function addPaymentMethod(
  input: CardInput,
): Promise<ActionResult<{ message: string }>> {
  const { user, patientId } = await requirePatient();

  if (paymentProvider().name !== "mock") {
    return fail("Guarda tu tarjeta desde el formulario seguro de la pasarela.");
  }

  const parsed = cardSchema.safeParse(input);
  if (!parsed.success) {
    return fail(parsed.error.issues[0]?.message ?? "Revisa los datos de la tarjeta.");
  }
  const { number, expMonth, expYear, makeDefault } = parsed.data;

  if (!luhnValid(number)) {
    return fail("Revisa el número de la tarjeta.");
  }

  const now = new Date();
  if (
    expYear < now.getFullYear() ||
    (expYear === now.getFullYear() && expMonth < now.getMonth() + 1)
  ) {
    return fail("La tarjeta ya venció.");
  }

  const existing = await prisma.paymentMethod.count({ where: { patientId } });
  const last4 = number.slice(-4);
  const brand = brandOf(number);

  const duplicate = await prisma.paymentMethod.findFirst({
    where: { patientId, brand, last4, expMonth, expYear },
    select: { id: true },
  });
  if (duplicate) {
    return fail("Ya tienes guardada esa tarjeta.");
  }

  const isDefault = makeDefault === true || existing === 0;
  if (isDefault) {
    await prisma.paymentMethod.updateMany({
      where: { patientId },
      data: { isDefault: false },
    });
  }

  await prisma.paymentMethod.create({
    data: {
      patientId,
      // Token simulado de la pasarela: el PAN nunca toca nuestra base.
      token: `pm_mock_${brand.toLowerCase()}_${last4}_${Date.now().toString(36)}`,
      brand,
      last4,
      expMonth,
      expYear,
      isDefault,
    },
  });

  await audit({
    actorId: user.id,
    action: "PAYMENT_METHOD_ADDED",
    entityType: "PaymentMethod",
    detail: { brand, last4 },
  });

  revalidatePath("/app/perfil");

  return { ok: true, message: `Guardamos tu tarjeta ${brand} •••• ${last4}.` };
}

/**
 * Primer paso del alta de tarjeta con pasarela real: pide el permiso y
 * devuelve lo que el navegador necesita para abrir el formulario seguro.
 *
 * No se guarda nada todavía. Si el paciente abandona a medias, lo único que
 * queda es un permiso sin usar en la pasarela.
 */
export async function startCardSetup(): Promise<
  ActionResult<{ setupId: string; clientSecret: string }>
> {
  const { patientId } = await requirePatient();

  const customerRef = await ensureGatewayCustomer(patientId);
  const setup = await paymentProvider().prepareCardSetup(customerRef);

  if (!setup.clientSecret) {
    return fail("La pasarela de pago no está configurada.");
  }

  return { ok: true, setupId: setup.setupId, clientSecret: setup.clientSecret };
}

/**
 * Segundo paso: el navegador ya mandó la tarjeta a la pasarela y vuelve con el
 * folio del permiso. Aquí se comprueba contra la pasarela —nunca se cree lo
 * que diga el cliente— y se guarda la referencia junto con los cuatro dígitos
 * que el paciente necesita para reconocerla.
 */
export async function finishCardSetup(
  setupId: string,
  makeDefault = false,
): Promise<ActionResult<{ message: string }>> {
  const { user, patientId } = await requirePatient();

  const customerRef = await ensureGatewayCustomer(patientId);
  const resultado = await paymentProvider().confirmCardSetup(setupId);
  if (!resultado.ok) {
    return fail(resultado.error);
  }

  /*
   * El `setupId` viaja por el cliente, así que podría ser el de otra persona.
   * La tarjeta solo se guarda si quedó colgada del cliente de este paciente.
   */
  if (resultado.customerRef !== customerRef) {
    return fail("No encontramos esa tarjeta.");
  }

  const { card, methodRef } = resultado;

  const duplicate = await prisma.paymentMethod.findFirst({
    where: { patientId, token: methodRef },
    select: { id: true },
  });
  if (duplicate) {
    return { ok: true, message: "Esa tarjeta ya estaba guardada." };
  }

  const existing = await prisma.paymentMethod.count({ where: { patientId } });
  const isDefault = makeDefault || existing === 0;
  if (isDefault) {
    await prisma.paymentMethod.updateMany({
      where: { patientId },
      data: { isDefault: false },
    });
  }

  await prisma.paymentMethod.create({
    data: {
      patientId,
      token: methodRef,
      brand: card.brand,
      last4: card.last4,
      expMonth: card.expMonth,
      expYear: card.expYear,
      isDefault,
    },
  });

  await audit({
    actorId: user.id,
    action: "PAYMENT_METHOD_ADDED",
    entityType: "PaymentMethod",
    detail: { brand: card.brand, last4: card.last4 },
  });

  revalidatePath("/app/perfil");

  return {
    ok: true,
    message: `Guardamos tu tarjeta ${card.brand} •••• ${card.last4}.`,
  };
}

export async function removePaymentMethod(
  paymentMethodId: string,
): Promise<ActionResult<{ message: string }>> {
  const { user, patientId } = await requirePatient();

  const method = await prisma.paymentMethod.findUnique({
    where: { id: paymentMethodId },
  });
  if (!method || method.patientId !== patientId) {
    return fail("No encontramos esa tarjeta.");
  }

  // Primero en la pasarela: si falla el borrado local, no queda una tarjeta
  // cobrable que el paciente cree haber quitado.
  await paymentProvider().detachCard(method.token);
  await prisma.paymentMethod.delete({ where: { id: paymentMethodId } });

  // Si quitamos la predeterminada, la siguiente toma su lugar.
  if (method.isDefault) {
    const next = await prisma.paymentMethod.findFirst({
      where: { patientId },
      orderBy: { id: "asc" },
    });
    if (next) {
      await prisma.paymentMethod.update({
        where: { id: next.id },
        data: { isDefault: true },
      });
    }
  }

  await audit({
    actorId: user.id,
    action: "PAYMENT_METHOD_REMOVED",
    entityType: "PaymentMethod",
    entityId: paymentMethodId,
    detail: { brand: method.brand, last4: method.last4 },
  });

  revalidatePath("/app/perfil");

  return {
    ok: true,
    message: `Quitamos la tarjeta ${method.brand} •••• ${method.last4}.`,
  };
}

export async function setDefaultPaymentMethod(
  paymentMethodId: string,
): Promise<ActionResult<{ message: string }>> {
  const { patientId } = await requirePatient();

  const method = await prisma.paymentMethod.findUnique({
    where: { id: paymentMethodId },
  });
  if (!method || method.patientId !== patientId) {
    return fail("No encontramos esa tarjeta.");
  }

  await prisma.paymentMethod.updateMany({
    where: { patientId },
    data: { isDefault: false },
  });
  await prisma.paymentMethod.update({
    where: { id: paymentMethodId },
    data: { isDefault: true },
  });

  revalidatePath("/app/perfil");

  return { ok: true, message: "Esta tarjeta quedó como predeterminada." };
}

// -------------------------------------------------- Derechos ARCO (§13)

/**
 * Exporta los datos del paciente en JSON (derecho de Acceso y Portabilidad).
 * Devolvemos el contenido para que el navegador lo descargue; así la
 * exportación no deja archivos en el servidor.
 */
export async function exportMyData(): Promise<
  ActionResult<{ filename: string; json: string }>
> {
  const { user, patientId } = await requirePatient();

  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    include: {
      user: true,
      paymentMethods: true,
      consents: true,
      appointments: {
        orderBy: { startsAt: "asc" },
        include: {
          service: true,
          professional: { include: { user: true } },
          room: true,
          payments: true,
        },
      },
      records: {
        include: {
          progressNotes: true,
          documents: true,
          prescriptions: true,
          instructions: true,
        },
      },
      referrals: true,
      labStudies: true,
      exerciseLogs: true,
      mealPhotos: true,
      measurements: true,
      wellbeingLogs: true,
      moodLogs: true,
      credits: true,
      pharmacyOrders: true,
      specialRequests: true,
    },
  });
  if (!patient) return fail("No encontramos tu expediente.");

  const accessLogs = await prisma.accessLog.findMany({
    where: { patientId },
    orderBy: { at: "desc" },
    include: { actor: { select: { name: true } } },
  });

  const payload = {
    generadoEl: new Date().toISOString(),
    aviso:
      "Exportación de datos personales solicitada por el titular conforme a la LFPDPPP (derechos ARCO).",
    titular: {
      nombre: patient.user.name,
      correo: patient.user.email,
      telefono: patient.user.phone,
      folio: patient.folio,
      fechaDeNacimiento: patient.birthDate.toISOString().slice(0, 10),
      sexo: patient.sex,
      alergias: patient.allergies,
      direccion: patient.address,
      contactoDeEmergencia: patient.emergencyContact,
    },
    metodosDePago: patient.paymentMethods.map((pm) => ({
      marca: pm.brand,
      ultimos4: pm.last4,
      vence: `${String(pm.expMonth).padStart(2, "0")}/${pm.expYear}`,
      predeterminada: pm.isDefault,
    })),
    consentimientos: patient.consents.map((c) => ({
      tipo: c.kind,
      version: c.version,
      otorgado: c.grantedAt.toISOString(),
      revocado: c.revokedAt?.toISOString() ?? null,
    })),
    citas: patient.appointments.map((a) => ({
      folio: a.folio,
      servicio: a.service.name,
      profesional: `${a.professional.title} ${a.professional.user.name}`,
      consultorio: a.room?.name ?? null,
      inicio: a.startsAt.toISOString(),
      estado: a.status,
      formaDePago: a.paymentMode,
      pagos: a.payments.map((p) => ({
        monto: p.amount,
        metodo: p.method,
        estado: p.status,
        pagado: p.paidAt?.toISOString() ?? null,
      })),
    })),
    expedientesPorArea: patient.records.map((r) => ({
      area: r.specialty,
      motivo: r.reason,
      antecedentes: r.background,
      exploracion: r.examination,
      diagnostico: r.diagnosis,
      plan: r.plan,
      notas: r.progressNotes.map((n) => ({
        fecha: n.createdAt.toISOString(),
        subjetivo: n.subjective,
        objetivo: n.objective,
        analisis: n.assessment,
        plan: n.plan,
        firmada: n.signedAt?.toISOString() ?? null,
      })),
      documentos: r.documents.map((d) => ({
        titulo: d.title,
        tipo: d.kind,
        emitido: d.issuedAt.toISOString(),
      })),
      recetas: r.prescriptions.map((p) => ({
        emitida: p.issuedAt.toISOString(),
        vigenteHasta: p.validUntil.toISOString(),
        medicamentos: JSON.parse(p.items),
        indicaciones: p.indications,
      })),
      indicaciones: r.instructions.map((i) => ({
        creada: i.createdAt.toISOString(),
        renglones: JSON.parse(i.rows),
        observaciones: i.observations,
      })),
    })),
    referenciasInternas: patient.referrals.map((r) => ({
      de: r.fromSpecialty,
      para: r.toSpecialty,
      motivo: r.reason,
      estado: r.status,
      vigencia: r.validity,
      elementosCompartidos: parseSharedItems(r.sharedItems).map((i) => i.label),
      venceEl: r.expiresAt?.toISOString() ?? null,
    })),
    laboratorio: patient.labStudies.map((s) => ({
      estudio: s.name,
      etapa: s.stage,
      muestra: s.sampleTakenAt?.toISOString() ?? null,
      validado: s.validatedAt?.toISOString() ?? null,
      valores: JSON.parse(s.values),
    })),
    seguimiento: {
      ejerciciosRealizados: patient.exerciseLogs.map((l) => ({
        dia: l.day,
        hecho: l.done,
      })),
      fotosDeComida: patient.mealPhotos.map((p) => ({
        tiempo: p.mealType,
        tomada: p.takenAt.toISOString(),
        estado: p.status,
        retroalimentacion: p.feedback,
      })),
      medicionesCorporales: patient.measurements.map((m) => ({
        fecha: m.date.toISOString(),
        pesoKg: m.weightKg,
        cinturaCm: m.waistCm,
        caderaCm: m.hipCm,
        grasaPct: m.bodyFatPct,
      })),
      bienestar: patient.wellbeingLogs.map((w) => ({
        fecha: w.date.toISOString(),
        metrica: w.metric,
        valor: w.value,
      })),
      animo: patient.moodLogs.map((m) => ({ dia: m.day, nivel: m.level })),
    },
    farmacia: {
      pedidos: patient.pharmacyOrders.map((o) => ({
        folio: o.folio,
        estado: o.status,
        total: o.total,
        creado: o.createdAt.toISOString(),
      })),
      solicitudesEspeciales: patient.specialRequests.map((s) => ({
        descripcion: s.description,
        estado: s.status,
        creada: s.createdAt.toISOString(),
      })),
    },
    saldoAFavor: patient.credits.map((c) => ({
      monto: c.amount,
      usado: c.usedAt?.toISOString() ?? null,
    })),
    bitacoraDeAccesos: accessLogs.map((l) => ({
      quien: l.actor.name,
      que: l.resourceType,
      cuando: l.at.toISOString(),
      porReferencia: l.referralId,
    })),
  };

  await audit({
    actorId: user.id,
    action: "ARCO_EXPORT",
    entityType: "Patient",
    entityId: patientId,
  });

  return {
    ok: true,
    filename: `salud-vital-${patient.folio}-datos.json`,
    json: JSON.stringify(payload, null, 2),
  };
}

/**
 * Deja registrada la solicitud de cancelación de datos.
 * No borramos el expediente: la NOM-004 obliga a conservarlo, así que la
 * solicitud se turna al responsable de datos personales (spec §13).
 */
export async function requestDataCancellation(
  note: string,
): Promise<ActionResult<{ message: string }>> {
  const { user, patientId } = await requirePatient();

  await audit({
    actorId: user.id,
    action: "ARCO_CANCELLATION_REQUESTED",
    entityType: "Patient",
    entityId: patientId,
    detail: { note: note.slice(0, 500) },
  });

  return {
    ok: true,
    message:
      "Registramos tu solicitud. El responsable de datos personales te responderá en un plazo máximo de 20 días hábiles.",
  };
}

// ------------------------------------------------------------ Cerrar sesión

export async function signOut(): Promise<never> {
  const { user } = await requirePatient();
  await audit({
    actorId: user.id,
    action: "LOGOUT",
    entityType: "User",
    entityId: user.id,
  });
  await destroySession();
  redirect("/login");
}
