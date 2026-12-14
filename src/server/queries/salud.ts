import "server-only";

import { prisma } from "@/lib/db";
import { signedUrl } from "@/lib/storage";
import { parseSharedItems } from "@/lib/access";
import { gatewayConfig } from "@/lib/payments";
import type { GatewayConfig } from "@/lib/stripe-browser";
import {
  CLINIC_TZ,
  dayKey,
  dayMonth,
  dayNumber,
  endOfDay,
  longDate,
  shortDateTime,
  startOfDay,
  time,
  weekdayInTz,
  weekdayShort,
} from "@/lib/format";
import {
  DOCUMENT_KIND_LABEL,
  LAB_STAGE_LABEL,
  REFERRAL_STATUS_LABEL,
  REFERRAL_VALIDITY_LABEL,
  SPECIALTY_LABEL,
  SPECIALTY_SHORT,
  sexLabel,
  type DocumentKind,
  type LabStage,
  type ReferralStatus,
  type ReferralValidity,
  type Specialty,
} from "@/lib/enums";

/**
 * Cargadores de Mi salud, Medicina y especialidades, Privacidad y Perfil
 * (spec §7.4, §7.8, §7.12).
 *
 * Todas las funciones reciben el `patientId` de la sesión y filtran por él:
 * la autorización se resuelve en el servidor, nunca en el cliente.
 * Devuelven DTO planos (fechas en ISO o ya formateadas) para poder pasarlos
 * a componentes de cliente sin instancias de `Date`.
 */

const UPCOMING_STATUSES = [
  "PENDING_CONFIRMATION",
  "CONFIRMED",
  "CHECKED_IN",
  "IN_CONSULTATION",
];

/** Especialidades que viven bajo la tarjeta "Medicina y especialidades". */
const MEDICAL_SPECIALTIES: Specialty[] = ["MEDICINA", "ESPECIALIDADES"];

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "mié 25" — como aparece en la tarjeta de Psicología de la spec §7.4. */
function weekdayAndDay(date: Date): string {
  return `${weekdayShort(date).toLowerCase()} ${dayNumber(date)}`;
}

// ------------------------------------------------------- Referencias (§6.2)

export type PendingReferral = {
  id: string;
  title: string;
  fromSpecialtyLabel: string;
  toSpecialtyLabel: string;
  fromProfessionalName: string;
  toProfessionalName: string | null;
  reason: string;
  validityLabel: string;
  items: string[];
  /** Resultado recién tomado, para mostrar el aviso verde o gris (§7.4). */
  outcome: { decision: "AUTHORIZED" | "DECLINED"; message: string } | null;
};

/** Cuánto tiempo sigue visible el aviso de resultado tras decidir. */
const OUTCOME_WINDOW_MS = 2 * 60_000;

/**
 * Referencias que esperan la decisión del paciente, más las decididas hace
 * muy poco.
 *
 * Las recién decididas se incluyen a propósito: toda server action refresca
 * la ruta actual, así que si la tarjeta desapareciera de inmediato el
 * paciente nunca alcanzaría a leer la confirmación.
 */
export async function getPendingReferrals(
  patientId: string,
  now = new Date(),
): Promise<PendingReferral[]> {
  const since = new Date(now.getTime() - OUTCOME_WINDOW_MS);

  const rows = await prisma.referral.findMany({
    where: {
      patientId,
      OR: [
        { status: "AWAITING_PATIENT" },
        {
          status: { in: ["AUTHORIZED", "DECLINED"] },
          patientDecisionAt: { gte: since },
        },
      ],
    },
    orderBy: { createdAt: "desc" },
    include: {
      fromProfessional: { include: { user: true } },
      toProfessional: { include: { user: true } },
    },
  });

  return rows.map((r) => {
    const toLabel = SPECIALTY_SHORT[r.toSpecialty as Specialty];

    return {
      id: r.id,
      title: `Referencia interna: ${SPECIALTY_SHORT[r.fromSpecialty as Specialty]} → ${toLabel}`,
      fromSpecialtyLabel: SPECIALTY_SHORT[r.fromSpecialty as Specialty],
      toSpecialtyLabel: toLabel,
      fromProfessionalName: `${r.fromProfessional.title} ${r.fromProfessional.user.name}`,
      toProfessionalName: r.toProfessional
        ? `${r.toProfessional.title} ${r.toProfessional.user.name}`
        : null,
      reason: r.reason,
      validityLabel: REFERRAL_VALIDITY_LABEL[r.validity as ReferralValidity],
      items: parseSharedItems(r.sharedItems).map((i) => i.label),
      outcome:
        r.status === "AUTHORIZED"
          ? {
              decision: "AUTHORIZED" as const,
              message: `Autorizado. ${SPECIALTY_LABEL[r.toSpecialty as Specialty]} ya puede ver la información compartida.`,
            }
          : r.status === "DECLINED"
            ? {
                decision: "DECLINED" as const,
                message:
                  "Referencia en pausa. Puedes autorizarla después desde Privacidad.",
              }
            : null,
    };
  });
}

// ----------------------------------------------- Tarjetas por área (§7.4)

export type AreaCard = {
  key: Specialty;
  title: string;
  href: string;
  summary: string;
  tintClassName: string;
  icon: "fisio" | "nutri" | "psico" | "medicina" | "lab";
  progress: { value: number; max: number; label: string } | null;
  badge: { text: string; tone: "blue" | "orange" | "green" } | null;
};

/**
 * Tarjetas de las áreas **activas** del paciente: tiene expediente o citas en
 * esa especialidad (o estudios, en el caso de Laboratorio). Cada resumen se
 * calcula con datos reales (spec §7.4).
 */
export async function getHealthAreas(
  patientId: string,
  now = new Date(),
): Promise<AreaCard[]> {
  const [records, appointments, labStudies] = await Promise.all([
    prisma.clinicalRecord.findMany({
      where: { patientId },
      select: { id: true, specialty: true },
    }),
    prisma.appointment.findMany({
      where: { patientId, status: { not: "CANCELLED" } },
      orderBy: { startsAt: "asc" },
      select: {
        startsAt: true,
        status: true,
        service: { select: { specialty: true } },
      },
    }),
    prisma.labStudy.findMany({
      where: { patientId },
      orderBy: { createdAt: "desc" },
      select: {
        name: true,
        stage: true,
        estimatedAt: true,
        seenByPatientAt: true,
      },
    }),
  ]);

  const recordBySpecialty = new Map(records.map((r) => [r.specialty, r.id]));
  const appointmentSpecialties = new Set(
    appointments.map((a) => a.service.specialty),
  );

  const isActive = (specialty: Specialty) =>
    recordBySpecialty.has(specialty) || appointmentSpecialties.has(specialty);

  const nextAppointmentOf = (specialty: Specialty) =>
    appointments.find(
      (a) =>
        a.service.specialty === specialty &&
        a.startsAt >= now &&
        UPCOMING_STATUSES.includes(a.status),
    ) ?? null;

  const cards: AreaCard[] = [];

  // --- Fisioterapia: rutina de hoy
  if (isActive("FISIO")) {
    const recordId = recordBySpecialty.get("FISIO");
    const program = recordId
      ? await prisma.exerciseProgram.findFirst({
          where: { recordId, active: true },
          include: { _count: { select: { exercises: true } } },
        })
      : null;

    let summary = "Programa de rehabilitación en curso";
    let progress: AreaCard["progress"] = null;

    if (program) {
      const total = program._count.exercises;
      const done = await prisma.exerciseLog.count({
        where: {
          patientId,
          programId: program.id,
          day: dayKey(now),
          done: true,
        },
      });
      summary = `Rutina de hoy · ${done} de ${total} ejercicios`;
      progress = {
        value: done,
        max: total,
        label: `Rutina de hoy: ${done} de ${total} ejercicios`,
      };
    }

    cards.push({
      key: "FISIO",
      title: "Fisioterapia",
      href: "/app/salud/fisioterapia",
      summary,
      tintClassName: "bg-ice text-blue",
      icon: "fisio",
      progress,
      badge: null,
    });
  }

  // --- Nutrición: plan y comidas registradas hoy
  if (isActive("NUTRI")) {
    const recordId = recordBySpecialty.get("NUTRI");
    const plan = recordId
      ? await prisma.nutritionPlan.findFirst({
          where: { recordId, active: true },
          orderBy: { week: "desc" },
        })
      : null;

    const mealsToday = await prisma.mealPhoto.count({
      where: {
        patientId,
        takenAt: { gte: startOfDay(now), lte: endOfDay(now) },
      },
    });

    const mealsPerDay = plan ? mealsInPlanDay(plan.days, now) : 0;
    const registered = `${plural(mealsToday, "comida registrada", "comidas registradas")} hoy`;

    cards.push({
      key: "NUTRI",
      title: "Nutrición",
      href: "/app/salud/nutricion",
      summary: plan
        ? `Plan semana ${plan.week} · ${registered}`
        : `Seguimiento nutricional · ${registered}`,
      tintClassName: "bg-green-bg text-green",
      icon: "nutri",
      progress:
        mealsPerDay > 0
          ? {
              value: Math.min(mealsToday, mealsPerDay),
              max: mealsPerDay,
              label: `${mealsToday} de ${mealsPerDay} comidas registradas hoy`,
            }
          : null,
      badge: null,
    });
  }

  // --- Psicología: próxima sesión y recursos sin leer
  if (isActive("PSICO")) {
    const recordId = recordBySpecialty.get("PSICO");
    const unread = recordId
      ? await prisma.therapyResource.count({
          where: { recordId, readAt: null },
        })
      : 0;
    const next = nextAppointmentOf("PSICO");

    cards.push({
      key: "PSICO",
      title: "Psicología",
      href: "/app/salud/psicologia",
      summary: next
        ? `Próxima sesión ${weekdayAndDay(next.startsAt)} · ${time(next.startsAt)}`
        : "Acompañamiento psicológico activo",
      tintClassName: "bg-orange-bg text-orange",
      icon: "psico",
      progress: null,
      badge:
        unread > 0
          ? { text: plural(unread, "nuevo", "nuevos"), tone: "orange" }
          : null,
    });
  }

  // --- Medicina y especialidades: recetas vigentes y documentos
  if (MEDICAL_SPECIALTIES.some(isActive)) {
    const recordIds = MEDICAL_SPECIALTIES.map((s) =>
      recordBySpecialty.get(s),
    ).filter((id): id is string => Boolean(id));

    const [prescriptions, documents] = await Promise.all([
      recordIds.length > 0
        ? prisma.prescription.count({
            where: { recordId: { in: recordIds }, validUntil: { gte: now } },
          })
        : 0,
      recordIds.length > 0
        ? prisma.clinicalDocument.count({
            where: { recordId: { in: recordIds }, visibleToPatient: true },
          })
        : 0,
    ]);

    cards.push({
      key: "MEDICINA",
      title: "Medicina y especialidades",
      href: "/app/salud/medicina",
      summary:
        prescriptions > 0
          ? `${plural(prescriptions, "receta vigente", "recetas vigentes")} · ${plural(documents, "documento", "documentos")}`
          : `${plural(documents, "documento", "documentos")} en tu expediente`,
      tintClassName: "bg-ice text-blue",
      icon: "medicina",
      progress: null,
      badge: null,
    });
  }

  // --- Laboratorio: resultados listos o estudio en proceso
  if (labStudies.length > 0 || appointmentSpecialties.has("LABORATORIO")) {
    const ready = labStudies.filter((s) => s.stage === "READY");
    const unseen = ready.filter((s) => s.seenByPatientAt === null);
    const inProgress = labStudies.find((s) => s.stage !== "READY");

    let summary = "Sin estudios registrados por ahora";
    // Lo que importa primero es lo que el paciente todavía no ha abierto;
    // si ya vio todo, resumimos el total de resultados disponibles.
    const pendingToOpen = unseen.length > 0 ? unseen : ready;
    if (pendingToOpen.length > 0) {
      summary =
        pendingToOpen.length === 1
          ? "Resultado listo para descargar"
          : `${pendingToOpen.length} resultados listos para descargar`;
    } else if (inProgress) {
      summary = `${inProgress.name} · ${LAB_STAGE_LABEL[inProgress.stage as LabStage]}`;
    }

    cards.push({
      key: "LABORATORIO",
      title: "Laboratorio",
      href: "/app/laboratorio",
      summary,
      tintClassName: "bg-green-bg text-green",
      icon: "lab",
      progress: null,
      badge:
        unseen.length > 0 ? { text: "Nuevo", tone: "green" } : null,
    });
  }

  return cards;
}

/** Número de tiempos de comida que el plan define para el día de hoy. */
function mealsInPlanDay(daysJson: string, now: Date): number {
  try {
    const days = JSON.parse(daysJson) as unknown[];
    if (!Array.isArray(days) || days.length === 0) return 0;
    const today = days[weekdayInTz(now) % days.length];
    return Array.isArray(today) ? today.length : 0;
  } catch {
    return 0;
  }
}

// ------------------------------------- Medicina y especialidades (§7.8)

export type ActivePrescription = {
  id: string;
  professionalName: string;
  specialtyLabel: string;
  /** "3 medicamentos · emitida 3 nov · válida 30 días" */
  summary: string;
};

export async function getActivePrescription(
  patientId: string,
  now = new Date(),
): Promise<ActivePrescription | null> {
  const row = await prisma.prescription.findFirst({
    where: {
      record: { patientId, specialty: { in: MEDICAL_SPECIALTIES } },
      validUntil: { gte: now },
    },
    orderBy: { issuedAt: "desc" },
    include: { professional: { include: { user: true } } },
  });
  if (!row) return null;

  const items = parsePrescriptionItems(row.items);
  const validDays = Math.max(
    1,
    Math.round(
      (row.validUntil.getTime() - row.issuedAt.getTime()) / 86_400_000,
    ),
  );

  return {
    id: row.id,
    professionalName: `${row.professional.title} ${row.professional.user.name}`,
    specialtyLabel:
      row.professional.subspecialty ??
      SPECIALTY_LABEL[row.professional.specialty as Specialty],
    summary: `${plural(items.length, "medicamento", "medicamentos")} · emitida ${dayMonth(row.issuedAt)} · válida ${validDays} días`,
  };
}

export type MedicalDocumentFilter = "RECETAS" | "INDICACIONES" | "CLINICOS";

export type MedicalDocument = {
  id: string;
  title: string;
  kindLabel: string;
  filter: MedicalDocumentFilter;
  authorName: string;
  dateLabel: string;
  /** Texto normalizado contra el que busca el filtro (médico, estudio o fecha). */
  searchText: string;
  downloadUrl: string;
  downloadName: string;
};

const FILTER_BY_KIND: Record<DocumentKind, MedicalDocumentFilter> = {
  PRESCRIPTION: "RECETAS",
  INSTRUCTIONS: "INDICACIONES",
  CLINICAL_DOC: "CLINICOS",
  PHOTO: "CLINICOS",
  CONSENT: "CLINICOS",
  LAB_REPORT: "CLINICOS",
  IMAGING: "CLINICOS",
};

/**
 * Documentos de Medicina y Especialidades visibles para el paciente.
 *
 * Cuando el documento corresponde a una receta o a unas indicaciones que
 * existen como entidad, la descarga apunta al PDF real generado en el
 * servidor; el resto usa una URL firmada del archivo almacenado.
 */
export async function getMedicalDocuments(
  patientId: string,
): Promise<MedicalDocument[]> {
  const records = await prisma.clinicalRecord.findMany({
    where: { patientId, specialty: { in: MEDICAL_SPECIALTIES } },
    select: { id: true },
  });
  const recordIds = records.map((r) => r.id);
  if (recordIds.length === 0) return [];

  const [documents, prescriptions, instructions] = await Promise.all([
    prisma.clinicalDocument.findMany({
      where: { recordId: { in: recordIds }, visibleToPatient: true },
      orderBy: { issuedAt: "desc" },
    }),
    prisma.prescription.findMany({
      where: { recordId: { in: recordIds } },
      select: { id: true, recordId: true, issuedAt: true },
    }),
    prisma.instruction.findMany({
      where: { recordId: { in: recordIds } },
      select: { id: true, recordId: true, sentAt: true, createdAt: true },
    }),
  ]);

  const authorIds = [...new Set(documents.map((d) => d.uploadedBy))];
  const authors = await prisma.user.findMany({
    where: { id: { in: authorIds } },
    include: { professional: true },
  });
  const authorById = new Map(
    authors.map((u) => [
      u.id,
      u.professional ? `${u.professional.title} ${u.name}` : u.name,
    ]),
  );

  return documents.map((doc) => {
    const kind = doc.kind as DocumentKind;
    const authorName = authorById.get(doc.uploadedBy) ?? "Salud Vital";

    // Preferimos el PDF generado cuando existe la entidad del mismo día.
    let downloadUrl = signedUrl(doc.fileKey);
    if (kind === "PRESCRIPTION") {
      const match = prescriptions.find(
        (p) =>
          p.recordId === doc.recordId &&
          dayKey(p.issuedAt) === dayKey(doc.issuedAt),
      );
      if (match) downloadUrl = `/api/documentos?tipo=receta&id=${match.id}`;
    } else if (kind === "INSTRUCTIONS") {
      const match = instructions.find(
        (i) =>
          i.recordId === doc.recordId &&
          dayKey(i.sentAt ?? i.createdAt) === dayKey(doc.issuedAt),
      );
      if (match) {
        downloadUrl = `/api/documentos?tipo=indicaciones&id=${match.id}`;
      }
    }

    const dateLabel = dayMonth(doc.issuedAt);

    return {
      id: doc.id,
      title: doc.title,
      kindLabel: DOCUMENT_KIND_LABEL[kind],
      filter: FILTER_BY_KIND[kind] ?? "CLINICOS",
      authorName,
      dateLabel,
      searchText: [
        doc.title,
        authorName,
        DOCUMENT_KIND_LABEL[kind],
        dateLabel,
        longDate(doc.issuedAt),
        doc.issuedAt.toISOString().slice(0, 10),
      ]
        .join(" ")
        .toLowerCase(),
      downloadUrl,
      downloadName: `${doc.title}.pdf`,
    };
  });
}

// --------------------------------------------------- Visor de receta (§7.8)

export type PrescriptionItem = {
  drug: string;
  dose: string;
  frequency: string;
  duration: string;
  notes?: string;
};

export type PrescriptionDetail = {
  id: string;
  folio: string;
  professionalName: string;
  specialtyLabel: string;
  cedula: string;
  patientName: string;
  patientFolio: string;
  issuedLabel: string;
  validUntilLabel: string;
  expired: boolean;
  items: PrescriptionItem[];
  indications: string | null;
  signatureHash: string;
};

function parsePrescriptionItems(json: string): PrescriptionItem[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as PrescriptionItem[]) : [];
  } catch {
    return [];
  }
}

/** Receta del paciente de la sesión. Devuelve `null` si no es suya. */
export async function getPrescriptionDetail(
  patientId: string,
  prescriptionId: string,
  now = new Date(),
): Promise<PrescriptionDetail | null> {
  const row = await prisma.prescription.findFirst({
    where: { id: prescriptionId, record: { patientId } },
    include: {
      professional: { include: { user: true } },
      record: { include: { patient: { include: { user: true } } } },
    },
  });
  if (!row) return null;

  const patient = row.record.patient;

  return {
    id: row.id,
    folio: `RX-${row.id.slice(-6).toUpperCase()}`,
    professionalName: `${row.professional.title} ${row.professional.user.name}`,
    specialtyLabel:
      row.professional.subspecialty ??
      SPECIALTY_LABEL[row.professional.specialty as Specialty],
    cedula: row.professional.cedula,
    patientName: patient.user.name,
    patientFolio: patient.folio,
    issuedLabel: longDate(row.issuedAt).replace(",", ""),
    validUntilLabel: longDate(row.validUntil).replace(",", ""),
    expired: row.validUntil < now,
    items: parsePrescriptionItems(row.items),
    indications: row.indications,
    signatureHash: row.signatureHash,
  };
}

// ------------------------------------------------------- Privacidad (§7.4)

export type ConsentRow = {
  id: string;
  title: string;
  description: string;
  grantedLabel: string;
  active: boolean;
};

export type PrivacyReferral = {
  id: string;
  title: string;
  status: ReferralStatus;
  statusLabel: string;
  statusTone: "green" | "orange" | "neutral" | "red";
  reason: string;
  items: string[];
  validityLabel: string;
  vigencyLabel: string;
  canRevoke: boolean;
  canAuthorize: boolean;
};

export type AccessLogRow = {
  id: string;
  actorName: string;
  actorRole: string;
  what: string;
  whenLabel: string;
  viaLabel: string | null;
};

export type PrivacyOverview = {
  consents: ConsentRow[];
  referrals: PrivacyReferral[];
  accessLogs: AccessLogRow[];
};

const CONSENT_TITLE: Record<string, string> = {
  PRIVACY_NOTICE: "Aviso de privacidad",
  INFORMED_CONSENT: "Consentimiento informado de tratamiento",
  REFERRAL: "Autorización de referencia interna",
};

const SHARED_RESOURCE_LABEL: Record<string, string> = {
  DIAGNOSIS: "Diagnóstico",
  HISTORY: "Historia clínica",
  PROGRESS_NOTES: "Notas de evolución",
  POSTURAL_ASSESSMENT: "Valoración postural",
  PHOTOS: "Fotografías clínicas",
  LAB_RESULTS: "Estudios de laboratorio",
  PRESCRIPTIONS: "Recetas",
  SHARED_BUNDLE: "Información compartida por referencia",
  LAB_STUDY: "Estudio de laboratorio",
};

function resourceLabel(resourceType: string): string {
  if (SHARED_RESOURCE_LABEL[resourceType]) {
    return SHARED_RESOURCE_LABEL[resourceType];
  }
  if (resourceType.startsWith("RECORD:")) {
    const specialty = resourceType.slice("RECORD:".length) as Specialty;
    return `Expediente de ${SPECIALTY_SHORT[specialty] ?? specialty}`;
  }
  return resourceType;
}

const STATUS_TONE: Record<ReferralStatus, PrivacyReferral["statusTone"]> = {
  AWAITING_PATIENT: "orange",
  AUTHORIZED: "green",
  ACCEPTED: "green",
  SCHEDULED: "green",
  DECLINED: "neutral",
  EXPIRED: "neutral",
  REVOKED: "red",
};

export async function getPrivacyOverview(
  patientId: string,
  now = new Date(),
): Promise<PrivacyOverview> {
  const [consents, referrals, logs] = await Promise.all([
    prisma.consent.findMany({
      where: { patientId },
      orderBy: { grantedAt: "desc" },
    }),
    prisma.referral.findMany({
      where: { patientId },
      orderBy: { createdAt: "desc" },
      include: {
        fromProfessional: { include: { user: true } },
        toProfessional: { include: { user: true } },
      },
    }),
    prisma.accessLog.findMany({
      where: { patientId },
      orderBy: { at: "desc" },
      take: 30,
      include: {
        actor: { include: { professional: true } },
        referral: true,
      },
    }),
  ]);

  const referralById = new Map(referrals.map((r) => [r.id, r]));

  return {
    consents: consents.map((c) => {
      const referral = referralById.get(c.version);
      const base = CONSENT_TITLE[c.kind] ?? c.kind;
      return {
        id: c.id,
        title: base,
        description: referral
          ? `${SPECIALTY_SHORT[referral.fromSpecialty as Specialty]} → ${SPECIALTY_SHORT[referral.toSpecialty as Specialty]} · ${referral.reason}`
          : `Versión ${c.version}`,
        grantedLabel: `Otorgado el ${longDate(c.grantedAt).replace(",", "")}`,
        active: c.revokedAt === null,
      };
    }),

    referrals: referrals.map((r) => {
      const status = r.status as ReferralStatus;
      const expired = Boolean(r.expiresAt && r.expiresAt <= now);
      const effective: ReferralStatus = expired && STATUS_TONE[status] === "green" ? "EXPIRED" : status;

      let vigency = "Sin vigencia activa";
      if (effective === "AWAITING_PATIENT") {
        vigency = `Si la autorizas, el acceso durará ${REFERRAL_VALIDITY_LABEL[r.validity as ReferralValidity].toLowerCase()}`;
      } else if (r.expiresAt && !expired) {
        vigency = `Vigente hasta el ${longDate(r.expiresAt).replace(",", "")}`;
      } else if (r.expiresAt && expired) {
        vigency = `Venció el ${longDate(r.expiresAt).replace(",", "")}`;
      } else if (effective === "REVOKED" && r.revokedAt) {
        vigency = `Revocada el ${longDate(r.revokedAt).replace(",", "")}`;
      } else if (
        r.validity === "UNTIL_DISCHARGE" &&
        STATUS_TONE[effective] === "green"
      ) {
        vigency = "Vigente hasta el alta";
      }

      return {
        id: r.id,
        title: `${SPECIALTY_SHORT[r.fromSpecialty as Specialty]} → ${SPECIALTY_SHORT[r.toSpecialty as Specialty]}${
          r.toProfessional
            ? ` · ${r.toProfessional.title} ${r.toProfessional.user.name}`
            : ""
        }`,
        status: effective,
        statusLabel: REFERRAL_STATUS_LABEL[effective],
        statusTone: STATUS_TONE[effective],
        reason: r.reason,
        items: parseSharedItems(r.sharedItems).map((i) => i.label),
        validityLabel: REFERRAL_VALIDITY_LABEL[r.validity as ReferralValidity],
        vigencyLabel: vigency,
        canRevoke:
          !expired && ["AUTHORIZED", "ACCEPTED", "SCHEDULED"].includes(effective),
        canAuthorize: ["AWAITING_PATIENT", "DECLINED"].includes(effective),
      };
    }),

    accessLogs: logs.map((log) => ({
      id: log.id,
      actorName: log.actor.professional
        ? `${log.actor.professional.title} ${log.actor.name}`
        : log.actor.name,
      actorRole: log.actor.professional
        ? SPECIALTY_LABEL[log.actor.professional.specialty as Specialty]
        : "Personal de Salud Vital",
      what: resourceLabel(log.resourceType),
      whenLabel: shortDateTime(log.at),
      viaLabel: log.referral
        ? `Referencia ${SPECIALTY_SHORT[log.referral.fromSpecialty as Specialty]} → ${SPECIALTY_SHORT[log.referral.toSpecialty as Specialty]}`
        : null,
    })),
  };
}

// ----------------------------------------------------------- Perfil (§7.12)

export type ProfileData = {
  name: string;
  email: string;
  phone: string | null;
  folio: string;
  birthLabel: string;
  ageLabel: string;
  sexLabel: string;
  allergies: string;
  address: string | null;
  emergencyContact: string | null;
  initials: string;
  avatarColor: string;
  paymentMethods: {
    id: string;
    brand: string;
    last4: string;
    expLabel: string;
    isDefault: boolean;
  }[];
  /** Pasarela activa y su llave pública (ver `PaymentContext`). */
  gateway: GatewayConfig;
};

/** "14 de mayo de 1992": la fecha de nacimiento sí necesita el año. */
const BIRTH_DATE_FORMAT = new Intl.DateTimeFormat("es-MX", {
  timeZone: CLINIC_TZ,
  day: "numeric",
  month: "long",
  year: "numeric",
});

export async function getProfile(
  patientId: string,
  now = new Date(),
): Promise<ProfileData | null> {
  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    include: {
      user: true,
      paymentMethods: { orderBy: [{ isDefault: "desc" }, { id: "asc" }] },
    },
  });
  if (!patient) return null;

  const years = Math.max(
    0,
    Math.floor(
      (now.getTime() - patient.birthDate.getTime()) / (365.25 * 86_400_000),
    ),
  );

  return {
    name: patient.user.name,
    email: patient.user.email,
    phone: patient.user.phone,
    folio: patient.folio,
    birthLabel: BIRTH_DATE_FORMAT.format(patient.birthDate),
    ageLabel: `${years} años`,
    sexLabel: sexLabel(patient.sex),
    allergies: patient.allergies,
    address: patient.address,
    emergencyContact: patient.emergencyContact,
    initials: patient.user.initials,
    avatarColor: patient.user.avatarColor,
    paymentMethods: patient.paymentMethods.map((pm) => ({
      id: pm.id,
      brand: pm.brand,
      last4: pm.last4,
      expLabel: `${String(pm.expMonth).padStart(2, "0")}/${String(pm.expYear).slice(-2)}`,
      isDefault: pm.isDefault,
    })),
    gateway: gatewayConfig(),
  };
}

// ------------------------------------- Resúmenes de las áreas de la Fase 2

