/**
 * Datos semilla · Salud Vital (spec §15)
 *
 * Recrea el escenario del prototipo con fechas relativas al día de ejecución.
 * Todos los nombres y cifras son ficticios y sirven solo como demostración.
 *
 *   npm run seed
 */

import "dotenv/config";
import { hash } from "@node-rs/argon2";
import { randomBytes, createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderSeedLabReport } from "./seed-lab-report";
import { seedCatalogoFisio } from "./seed-catalogo";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../src/generated/prisma/client";
import { clinicWallTime, dayKey, startOfDay } from "../src/lib/format";

const adapter = new PrismaBetterSqlite3({
  url: process.env.DATABASE_URL ?? "file:./dev.db",
});
const prisma = new PrismaClient({ adapter });

/** Contraseña de todas las cuentas de demostración. */
const DEMO_PASSWORD = "SaludVital2026";

// ------------------------------------------------------------- Utilidades

const DAY_MS = 86_400_000;

/** Medianoche de hoy en la zona de la clínica, no en la del servidor. */
const todayMidnight = startOfDay(new Date());

/**
 * Hora de pared de la clínica, con desplazamiento en días respecto a hoy.
 * Importante: el servidor puede estar en otra zona horaria; sembrar con
 * `setHours` dejaría las citas corridas una hora al mostrarlas.
 */
function at(dayOffset: number, hhmm: string): Date {
  const [year, month, day] = dayKey(
    new Date(todayMidnight.getTime() + dayOffset * DAY_MS),
  )
    .split("-")
    .map(Number);
  const [hour, minute] = hhmm.split(":").map(Number);
  return clinicWallTime(year, month, day, hour, minute);
}

/**
 * Marca de tiempo en el pasado reciente.
 *
 * Para lo que el prototipo da por ocurrido "hoy" (notificaciones, revisión de
 * fotos, validación de un estudio). Si se fijara una hora de pared y la demo
 * se corriera antes de esa hora, quedaría en el futuro y la interfaz mostraría
 * "hace 0 s".
 */
function minutesAgo(minutes: number): Date {
  return new Date(Date.now() - minutes * 60_000);
}

/** Día de la semana de hoy en la zona de la clínica (0 = domingo). */
function clinicWeekday(date: Date): number {
  const name = new Intl.DateTimeFormat("en-US", {
    timeZone: process.env.CLINIC_TIMEZONE ?? "America/Mexico_City",
    weekday: "short",
  }).format(date);
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(name);
}

/** Días hasta el próximo `weekday` (1 = lunes … 0 = domingo). Siempre > 0. */
function daysToNext(weekday: number): number {
  const current = clinicWeekday(todayMidnight);
  const diff = (weekday - current + 7) % 7;
  return diff === 0 ? 7 : diff;
}

function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase();
}

function nonce(): string {
  return randomBytes(12).toString("base64url");
}

function signatureOf(content: string, authorId: string, signedAt: Date): string {
  return createHash("sha256")
    .update(`${content}|${authorId}|${signedAt.toISOString()}|${process.env.APP_SECRET}`)
    .digest("hex");
}

let folioSeq = 1030;
function nextFolio(): string {
  return `C-${folioSeq++}`;
}

const AVATAR_COLORS = [
  "#0E3B52",
  "#2F5BA8",
  "#1C5470",
  "#0F7A5E",
  "#B4540A",
  "#55677A",
];

function colorFor(index: number): string {
  return AVATAR_COLORS[index % AVATAR_COLORS.length];
}

// ------------------------------------------------------------------ Limpieza

async function wipe() {
  // En orden inverso de dependencias.
  const tables = [
    "accessLog",
    "auditLog",
    "noteAddendum",
    "progressNote",
    "recordVersion",
    "clinicalDocument",
    "prescription",
    "instruction",
    "exerciseLog",
    "programExercise",
    "exerciseProgram",
    "routineTemplateItem",
    "routineTemplate",
    "exercise",
    "nutritionPlan",
    "mealPhoto",
    "bodyMeasurement",
    "wellbeingLog",
    "moodLog",
    "therapyResource",
    "clinicalRecord",
    "chatMessage",
    "chatThread",
    "cartItem",
    "specialRequest",
    "pharmacyOrder",
    "product",
    "labDocument",
    "labStudy",
    "patientCredit",
    "payment",
    "appointment",
    "referral",
    "consent",
    "notification",
    "promotion",
    "scheduleBlock",
    "room",
    "service",
    "paymentMethod",
    "professional",
    "patient",
    "loginAttempt",
    "session",
    "user",
    "branch",
    "appSetting",
  ] as const;

  for (const table of tables) {
    // @ts-expect-error acceso dinámico al delegado
    await prisma[table].deleteMany();
  }
}

// ------------------------------------------------- Adjuntos de laboratorio

/**
 * Guarda un PDF en el almacén de archivos y lo adjunta al estudio.
 *
 * Repite a mano la ruta y la forma de la clave de `src/lib/storage.ts` en vez
 * de importarlo: ese módulo declara `server-only` y la semilla corre en Node a
 * secas. Si algún día cambia `STORAGE_LOCAL_DIR` o el formato de la clave, hay
 * que tocar los dos.
 */
async function attachLabReport(input: {
  study: { id: string; name: string; patientId: string; validatedAt: Date | null };
  patientName: string;
  patientFolio: string;
  orderedBy: string;
  uploadedBy: string;
  values: Array<{ analyte: string; value: string; unit: string; refRange: string }>;
}) {
  const pdf = await renderSeedLabReport({
    studyName: input.study.name,
    patientName: input.patientName,
    patientFolio: input.patientFolio,
    validatedAt: input.study.validatedAt ?? new Date(),
    orderedBy: input.orderedBy,
    values: input.values,
  });

  const root = path.resolve(
    process.cwd(),
    process.env.STORAGE_LOCAL_DIR ?? "./storage",
  );
  const fileKey = `laboratorio/${input.study.patientId}/${randomBytes(8).toString("hex")}.pdf`;
  const destino = path.join(root, fileKey);
  await mkdir(path.dirname(destino), { recursive: true });
  await writeFile(destino, pdf);

  await prisma.labDocument.create({
    data: {
      studyId: input.study.id,
      title: `Informe de ${input.study.name}`,
      fileKey,
      mime: "application/pdf",
      sizeBytes: pdf.byteLength,
      uploadedBy: input.uploadedBy,
      visibleToPatient: true,
    },
  });
}

// --------------------------------------------------------------------- Seed

async function main() {
  console.info("· Limpiando base de datos…");
  await wipe();

  const passwordHash = await hash(DEMO_PASSWORD);
  let avatarIndex = 0;

  async function createUser(input: {
    email: string;
    name: string;
    roles: string;
    phone?: string;
    branchIds?: string;
  }) {
    return prisma.user.create({
      data: {
        email: input.email,
        name: input.name,
        phone: input.phone ?? null,
        passwordHash,
        initials: initialsOf(input.name),
        avatarColor: colorFor(avatarIndex++),
        roles: input.roles,
        branchIds: input.branchIds ?? "",
      },
    });
  }

  // ------------------------------------------------------------- Sucursal
  console.info("· Sucursal y catálogos…");

  const branch = await prisma.branch.create({
    data: {
      name: "Sucursal Centro",
      address: "Av. Constitución 1200, Col. Centro",
      timezone: "America/Mexico_City",
    },
  });

  // -------------------------------------------------------------- Servicios

  const services = {
    fisio: await prisma.service.create({
      data: {
        specialty: "FISIO",
        name: "Fisioterapia",
        description: "Valoración o sesión de rehabilitación",
        priceMXN: 650,
        durationMin: 60,
        roomKind: "FISIOTERAPIA",
      },
    }),
    nutri: await prisma.service.create({
      data: {
        specialty: "NUTRI",
        name: "Nutrición",
        description: "Consulta, plan y medición corporal",
        priceMXN: 550,
        durationMin: 60,
        roomKind: "NUTRICION",
      },
    }),
    psico: await prisma.service.create({
      data: {
        specialty: "PSICO",
        name: "Psicología",
        description: "Sesión individual de 50 minutos",
        priceMXN: 800,
        durationMin: 50,
        roomKind: "PSICOLOGIA",
      },
    }),
    medicina: await prisma.service.create({
      data: {
        specialty: "MEDICINA",
        name: "Medicina general",
        description: "Consulta y receta digital",
        priceMXN: 700,
        durationMin: 45,
        roomKind: "MEDICINA",
      },
    }),
    especialidades: await prisma.service.create({
      data: {
        specialty: "ESPECIALIDADES",
        name: "Especialidades",
        description: "Ortopedia, ginecología y más",
        priceMXN: 1100,
        durationMin: 45,
        roomKind: "ESPECIALIDADES",
      },
    }),
    laboratorio: await prisma.service.create({
      data: {
        specialty: "LABORATORIO",
        name: "Laboratorio",
        description: "Toma de muestra programada · ayuno de 8 h recomendado",
        priceMXN: 450,
        durationMin: 20,
        requiresFasting: true,
        homeServiceSurcharge: 150,
        roomKind: "LABORATORIO",
        slotTimes: "07:00,07:30,08:00,08:30,09:00,09:30,10:00",
      },
    }),
  };

  // ---------------------------------------------------------------- Espacios

  const roomSpecs: { code: string; name: string; kind: string }[] = [
    { code: "C1", name: "Consultorio 1", kind: "MEDICINA" },
    { code: "C2", name: "Consultorio 2", kind: "MEDICINA" },
    { code: "C3", name: "Consultorio 3", kind: "FISIOTERAPIA" },
    { code: "C4", name: "Consultorio 4", kind: "FISIOTERAPIA" },
    { code: "C5", name: "Consultorio 5", kind: "NUTRICION" },
    { code: "C6", name: "Consultorio 6", kind: "ESPECIALIDADES" },
    { code: "C7", name: "Consultorio 7", kind: "RESERVA" },
    { code: "S1", name: "Sala 1", kind: "PSICOLOGIA" },
    { code: "S2", name: "Sala 2", kind: "PSICOLOGIA" },
    { code: "GYM", name: "Gimnasio terapéutico", kind: "FISIOTERAPIA" },
    { code: "LAB", name: "Toma de muestras", kind: "LABORATORIO" },
    { code: "FAR", name: "Farmacia", kind: "MOSTRADOR" },
  ];

  const rooms: Record<string, { id: string }> = {};
  for (const spec of roomSpecs) {
    rooms[spec.code] = await prisma.room.create({
      data: { branchId: branch.id, ...spec },
    });
  }

  // ----------------------------------------------------------- Profesionales
  console.info("· Profesionales y personal…");

  type ProSpec = {
    key: string;
    name: string;
    email: string;
    specialty: string;
    subspecialty: string;
    title: string;
    cedula: string;
    bio: string;
  };

  const proSpecs: ProSpec[] = [
    {
      key: "andres",
      name: "Andrés Rivas",
      email: "andres.rivas@saludvital.mx",
      specialty: "FISIO",
      subspecialty: "Rehabilitación musculoesquelética",
      title: "Lic.",
      cedula: "7845213",
      bio: "Especialista en columna y control motor lumbopélvico.",
    },
    {
      key: "sofiaT",
      name: "Sofía Treviño",
      email: "sofia.trevino@saludvital.mx",
      specialty: "FISIO",
      subspecialty: "Fisioterapia deportiva",
      title: "Lic.",
      cedula: "8123477",
      bio: "Readaptación deportiva y prevención de lesiones.",
    },
    {
      key: "paula",
      name: "Paula Medina",
      email: "paula.medina@saludvital.mx",
      specialty: "NUTRI",
      subspecialty: "Nutrición clínica",
      title: "Lic.",
      cedula: "9012366",
      bio: "Manejo nutricional de sobrepeso y síndrome metabólico.",
    },
    {
      key: "diego",
      name: "Diego Ramos",
      email: "diego.ramos@saludvital.mx",
      specialty: "NUTRI",
      subspecialty: "Nutrición deportiva",
      title: "Lic.",
      cedula: "9154822",
      bio: "Planes de alimentación para rendimiento físico.",
    },
    {
      key: "laura",
      name: "Laura Castillo",
      email: "laura.castillo@saludvital.mx",
      specialty: "PSICO",
      subspecialty: "Terapia cognitivo-conductual",
      title: "Mtra.",
      cedula: "6677881",
      bio: "Ansiedad, manejo del estrés y dolor crónico.",
    },
    {
      key: "ivan",
      name: "Iván Herrera",
      email: "ivan.herrera@saludvital.mx",
      specialty: "PSICO",
      subspecialty: "Terapia de pareja",
      title: "Mtro.",
      cedula: "6677999",
      bio: "Terapia de pareja y familia.",
    },
    {
      key: "jorge",
      name: "Jorge Salinas",
      email: "jorge.salinas@saludvital.mx",
      specialty: "MEDICINA",
      subspecialty: "Medicina familiar",
      title: "Dr.",
      cedula: "4455221",
      bio: "Medicina familiar y atención primaria.",
    },
    {
      key: "elena",
      name: "Elena Ruiz",
      email: "elena.ruiz@saludvital.mx",
      specialty: "MEDICINA",
      subspecialty: "Medicina interna",
      title: "Dra.",
      cedula: "4455777",
      bio: "Medicina interna y enfermedades crónicas.",
    },
    {
      key: "ricardo",
      name: "Ricardo Paz",
      email: "ricardo.paz@saludvital.mx",
      specialty: "ESPECIALIDADES",
      subspecialty: "Ortopedia y traumatología",
      title: "Dr.",
      cedula: "3322110",
      bio: "Cirugía ortopédica y lesiones deportivas.",
    },
    {
      key: "monica",
      name: "Mónica Lara",
      email: "monica.lara@saludvital.mx",
      specialty: "ESPECIALIDADES",
      subspecialty: "Ginecología",
      title: "Dra.",
      cedula: "3322998",
      bio: "Ginecología y salud reproductiva.",
    },
  ];

  const pros: Record<string, { id: string; userId: string; name: string; title: string; specialty: string }> = {};

  for (const spec of proSpecs) {
    const user = await createUser({
      email: spec.email,
      name: spec.name,
      roles: "PROFESSIONAL",
      branchIds: branch.id,
    });
    const professional = await prisma.professional.create({
      data: {
        userId: user.id,
        specialty: spec.specialty,
        subspecialty: spec.subspecialty,
        title: spec.title,
        cedula: spec.cedula,
        bio: spec.bio,
        // El prototipo no muestra chat con Psicología (spec §7.11).
        chatEnabled: spec.specialty !== "PSICO",
      },
    });
    pros[spec.key] = {
      id: professional.id,
      userId: user.id,
      name: spec.name,
      title: spec.title,
      specialty: spec.specialty,
    };

    // Turnos: lunes a viernes 08:00–20:00, sábado 08:00–14:00.
    for (const weekday of [1, 2, 3, 4, 5]) {
      await prisma.scheduleBlock.create({
        data: {
          professionalId: professional.id,
          branchId: branch.id,
          weekday,
          startMin: 8 * 60,
          endMin: 20 * 60,
        },
      });
    }
    await prisma.scheduleBlock.create({
      data: {
        professionalId: professional.id,
        branchId: branch.id,
        weekday: 6,
        startMin: 8 * 60,
        endMin: 14 * 60,
      },
    });
  }

  // ------------------------------------------------------------------ Staff

  await createUser({
    email: "direccion@saludvital.mx",
    name: "Beatriz Campos",
    roles: "DIRECTOR",
    branchIds: branch.id,
  });
  const receptionUser = await createUser({
    email: "recepcion@saludvital.mx",
    name: "Daniela Ortiz",
    roles: "RECEPTION",
    branchIds: branch.id,
  });
  await createUser({
    email: "marketing@saludvital.mx",
    name: "Hugo Benítez",
    roles: "MARKETING",
    branchIds: branch.id,
  });
  await createUser({
    email: "farmacia@saludvital.mx",
    name: "Rosa Villalobos",
    roles: "PHARMACY",
    branchIds: branch.id,
  });
  const labUser = await createUser({
    email: "laboratorio@saludvital.mx",
    name: "Víctor Juárez",
    roles: "LAB",
    branchIds: branch.id,
  });
  await createUser({
    email: "admin@saludvital.mx",
    name: "Sistema Salud Vital",
    roles: "SUPERADMIN",
    branchIds: branch.id,
  });

  // -------------------------------------------------------------- Pacientes
  console.info("· Pacientes…");

  // 482 queda reservado para Mariana (PAC-00482, folio del prototipo).
  let folioSeqPatient = 483;

  async function createPatient(input: {
    name: string;
    email: string;
    birthDate: Date;
    sex: string;
    phone?: string;
    allergies?: string;
    address?: string;
    emergencyContact?: string;
    folio?: string;
  }) {
    const user = await createUser({
      email: input.email,
      name: input.name,
      roles: "PATIENT",
      phone: input.phone,
      branchIds: branch.id,
    });
    const folio = input.folio ?? `PAC-${String(folioSeqPatient++).padStart(5, "0")}`;
    const patient = await prisma.patient.create({
      data: {
        userId: user.id,
        folio,
        birthDate: input.birthDate,
        sex: input.sex,
        allergies: input.allergies ?? "Sin alergias conocidas",
        address: input.address ?? null,
        emergencyContact: input.emergencyContact ?? null,
      },
    });
    await prisma.consent.create({
      data: {
        patientId: patient.id,
        kind: "PRIVACY_NOTICE",
        version: "2026-01",
      },
    });
    return { user, patient };
  }

  const mariana = await createPatient({
    name: "Mariana López Herrera",
    email: "mariana@example.com",
    phone: "8112345678",
    birthDate: new Date(1992, 4, 14),
    sex: "F",
    allergies: "Sin alergias conocidas",
    address: "Av. Constitución 1450, Col. Centro",
    emergencyContact: "Rodrigo López · 81 1234 9876",
    folio: "PAC-00482",
  });

  await prisma.paymentMethod.create({
    data: {
      patientId: mariana.patient.id,
      token: "pm_mock_visa_4821",
      brand: "VISA",
      last4: "4821",
      expMonth: 8,
      expYear: 2028,
      isDefault: true,
    },
  });

  /*
   * Una segunda tarjeta que la pasarela simulada siempre rechaza, para poder
   * recorrer el camino del error sin inventarse nada. Los cuatro dígitos son
   * los de la tarjeta que Stripe rechaza en modo prueba (4000 ... 0002), así
   * que la misma prueba vale contra el mock y contra Stripe.
   */
  await prisma.paymentMethod.create({
    data: {
      patientId: mariana.patient.id,
      token: "pm_mock_visa_0002",
      brand: "VISA",
      last4: "0002",
      expMonth: 1,
      expYear: 2030,
      isDefault: false,
    },
  });

  await prisma.consent.create({
    data: {
      patientId: mariana.patient.id,
      kind: "INFORMED_CONSENT",
      version: "FISIO-2026-01",
    },
  });

  const otherPatientSpecs = [
    { name: "Roberto Gil", email: "roberto.gil@example.com", birthDate: new Date(1985, 2, 3), sex: "M" },
    { name: "Ana Fuentes", email: "ana.fuentes@example.com", birthDate: new Date(1996, 7, 21), sex: "F" },
    { name: "Carlos Méndez", email: "carlos.mendez@example.com", birthDate: new Date(1990, 10, 9), sex: "M" },
    { name: "Sofía Ibarra", email: "sofia.ibarra@example.com", birthDate: new Date(1999, 1, 17), sex: "F" },
    { name: "Luis Ortega", email: "luis.ortega@example.com", birthDate: new Date(1978, 5, 30), sex: "M" },
    { name: "Elena Duarte", email: "elena.duarte@example.com", birthDate: new Date(1966, 8, 12), sex: "F" },
    { name: "Patricia Núñez", email: "patricia.nunez@example.com", birthDate: new Date(1983, 3, 25), sex: "F" },
    { name: "Jorge Treviño", email: "jorge.trevino@example.com", birthDate: new Date(1972, 11, 2), sex: "M" },
    { name: "Ana Ruiz", email: "ana.ruiz@example.com", birthDate: new Date(1994, 6, 7), sex: "F" },
    { name: "Miguel Santana", email: "miguel.santana@example.com", birthDate: new Date(1988, 0, 19), sex: "M" },
    { name: "Lucía Peña", email: "lucia.pena@example.com", birthDate: new Date(2001, 9, 5), sex: "F" },
    { name: "Fernando Aguilar", email: "fernando.aguilar@example.com", birthDate: new Date(1969, 4, 28), sex: "M" },
  ];

  const others: Record<string, { userId: string; patientId: string; name: string }> = {};
  for (const spec of otherPatientSpecs) {
    const created = await createPatient(spec);
    others[spec.name] = {
      userId: created.user.id,
      patientId: created.patient.id,
      name: spec.name,
    };
  }

  // --------------------------------------------------------------- Citas
  console.info("· Citas y pagos…");

  async function createAppointment(input: {
    patientId: string;
    professionalId: string;
    serviceId: string;
    roomCode: string;
    startsAt: Date;
    durationMin: number;
    status: string;
    paymentMode: string;
    sessionNumber?: number;
    sessionTotal?: number;
    note?: string;
    amount?: number;
    paymentMethod?: string;
    paid?: boolean;
    checkInAt?: Date;
    checkInMethod?: string;
    cancelledAt?: Date;
    cancelReason?: string;
  }) {
    // La cita se "reservó" antes de ocurrir: sin esto todo el seed tendría
    // `createdAt` = ahora y la actividad reciente de Operación mostraría
    // ciento ochenta movimientos "hace un momento". La antelación se reparte
    // entre 2 h y 4 días para que Finanzas tenga cobros en línea cada día.
    const leadMs = (folioSeq % 5) * DAY_MS + 2 * 3_600_000;
    const bookedAt = new Date(
      Math.min(Date.now(), input.startsAt.getTime()) - leadMs,
    );

    const appointment = await prisma.appointment.create({
      data: {
        folio: nextFolio(),
        patientId: input.patientId,
        professionalId: input.professionalId,
        serviceId: input.serviceId,
        roomId: rooms[input.roomCode].id,
        createdAt: bookedAt,
        startsAt: input.startsAt,
        endsAt: addMinutes(input.startsAt, input.durationMin),
        status: input.status,
        paymentMode: input.paymentMode,
        sessionNumber: input.sessionNumber ?? null,
        sessionTotal: input.sessionTotal ?? null,
        note: input.note ?? null,
        qrNonce: nonce(),
        checkInAt: input.checkInAt ?? null,
        checkInMethod: input.checkInMethod ?? null,
        cancelledAt: input.cancelledAt ?? null,
        cancelReason: input.cancelReason ?? null,
      },
    });

    if (input.amount && input.amount > 0) {
      const paid = input.paid ?? input.paymentMode === "ONLINE";
      await prisma.payment.create({
        data: {
          appointmentId: appointment.id,
          amount: input.amount,
          method:
            input.paymentMethod ??
            (input.paymentMode === "ONLINE" ? "CARD_ONLINE" : "CASH"),
          provider: input.paymentMode === "ONLINE" ? "mock" : "desk",
          providerRef: paid ? `ch_seed_${nonce().slice(0, 10)}` : null,
          status: paid ? "PAID" : "PENDING",
          reconciliationStatus: paid
            ? input.paymentMode === "ONLINE"
              ? "RECONCILED"
              : "COLLECTED"
            : "TO_RECONCILE",
          // En línea se cobra al reservar; en recepción, al llegar.
          paidAt: paid
            ? input.paymentMode === "ONLINE"
              ? bookedAt
              : input.startsAt
            : null,
          cashierId: paid && input.paymentMode === "AT_DESK" ? receptionUser.id : null,
          createdAt: bookedAt,
        },
      });
    }

    return appointment;
  }

  // --- Próximas citas de Mariana (spec §15)

  const fisioTomorrow = await createAppointment({
    patientId: mariana.patient.id,
    professionalId: pros.andres.id,
    serviceId: services.fisio.id,
    roomCode: "C3",
    startsAt: at(1, "10:30"),
    durationMin: 60,
    status: "CONFIRMED",
    paymentMode: "ONLINE",
    sessionNumber: 6,
    sessionTotal: 12,
    amount: 650,
    note: "Sesión 6 de 12 · rehabilitación lumbar",
  });
  // El folio C-1030 del prototipo corresponde a esta cita.
  await prisma.appointment.update({
    where: { id: fisioTomorrow.id },
    data: { folio: "C-1030" },
  });

  await createAppointment({
    patientId: mariana.patient.id,
    professionalId: pros.paula.id,
    serviceId: services.nutri.id,
    roomCode: "C5",
    startsAt: at(daysToNext(1), "17:00"),
    durationMin: 60,
    status: "PENDING_CONFIRMATION",
    paymentMode: "AT_DESK",
    amount: 550,
    paid: false,
    note: "Seguimiento de plan semana 7",
  });

  await createAppointment({
    patientId: mariana.patient.id,
    professionalId: pros.laura.id,
    serviceId: services.psico.id,
    roomCode: "S2",
    startsAt: at(daysToNext(3), "12:00"),
    durationMin: 50,
    status: "PENDING_CONFIRMATION",
    paymentMode: "ONLINE",
    amount: 800,
    note: "Sesión 7",
  });

  // --- Historial de Mariana

  await createAppointment({
    patientId: mariana.patient.id,
    professionalId: pros.andres.id,
    serviceId: services.fisio.id,
    roomCode: "C3",
    startsAt: at(-7, "10:30"),
    durationMin: 60,
    status: "COMPLETED",
    paymentMode: "ONLINE",
    sessionNumber: 5,
    sessionTotal: 12,
    amount: 650,
    checkInAt: at(-7, "10:22"),
    checkInMethod: "QR",
  });
  await createAppointment({
    patientId: mariana.patient.id,
    professionalId: pros.andres.id,
    serviceId: services.fisio.id,
    roomCode: "C3",
    startsAt: at(-14, "10:30"),
    durationMin: 60,
    status: "COMPLETED",
    paymentMode: "ONLINE",
    sessionNumber: 4,
    sessionTotal: 12,
    amount: 650,
    checkInAt: at(-14, "10:26"),
    checkInMethod: "QR",
  });
  await createAppointment({
    patientId: mariana.patient.id,
    professionalId: pros.paula.id,
    serviceId: services.nutri.id,
    roomCode: "C5",
    // -12 y no -10 para no caer en domingo, día en que la clínica cierra.
    startsAt: at(-12, "17:00"),
    durationMin: 60,
    status: "COMPLETED",
    paymentMode: "AT_DESK",
    amount: 550,
    paid: true,
    paymentMethod: "TERMINAL",
  });
  await createAppointment({
    patientId: mariana.patient.id,
    professionalId: pros.jorge.id,
    serviceId: services.medicina.id,
    roomCode: "C1",
    startsAt: at(-22, "13:00"),
    durationMin: 45,
    status: "COMPLETED",
    paymentMode: "ONLINE",
    amount: 700,
  });
  await createAppointment({
    patientId: mariana.patient.id,
    professionalId: pros.laura.id,
    serviceId: services.psico.id,
    roomCode: "S2",
    startsAt: at(-7, "12:00"),
    durationMin: 50,
    status: "COMPLETED",
    paymentMode: "ONLINE",
    amount: 800,
  });

  // --- Agenda de hoy del fisioterapeuta Andrés Rivas (spec §8.1)

  const todayAgenda: {
    patient: string;
    time: string;
    label: string;
    note: string;
    status: string;
    paymentMode: string;
    room: string;
    sessionNumber?: number;
    sessionTotal?: number;
    checkIn?: string;
  }[] = [
    {
      patient: "Roberto Gil",
      time: "08:00",
      label: "Sesión 8 de 10",
      note: "Tendinopatía rotuliana",
      status: "COMPLETED",
      paymentMode: "ONLINE",
      room: "C3",
      sessionNumber: 8,
      sessionTotal: 10,
      checkIn: "07:52",
    },
    {
      patient: "Ana Fuentes",
      time: "09:00",
      label: "Valoración inicial",
      note: "Cervicalgia postural",
      status: "COMPLETED",
      paymentMode: "AT_DESK",
      room: "C3",
      checkIn: "08:55",
    },
    {
      patient: "Carlos Méndez",
      time: "10:30",
      label: "Referido por Medicina",
      note: "Esguince de tobillo grado II",
      status: "CHECKED_IN",
      paymentMode: "ONLINE",
      room: "C3",
      checkIn: "10:18",
    },
    {
      patient: "Sofía Ibarra",
      time: "12:00",
      label: "Sesión 3 de 8",
      note: "Readaptación deportiva",
      status: "CONFIRMED",
      paymentMode: "ONLINE",
      room: "GYM",
      sessionNumber: 3,
      sessionTotal: 8,
    },
    {
      patient: "Luis Ortega",
      time: "16:00",
      label: "Sesión 2 de 6",
      note: "Hombro doloroso",
      status: "CONFIRMED",
      paymentMode: "AT_DESK",
      room: "C3",
      sessionNumber: 2,
      sessionTotal: 6,
    },
    {
      patient: "Elena Duarte",
      time: "17:00",
      label: "Postoperatorio de rodilla",
      note: "Control de movilidad",
      status: "CONFIRMED",
      paymentMode: "ONLINE",
      room: "GYM",
    },
    {
      patient: "Patricia Núñez",
      time: "18:00",
      label: "Referida por Nutrición",
      note: "Actividad física de bajo impacto",
      status: "PENDING_CONFIRMATION",
      paymentMode: "AT_DESK",
      room: "C4",
    },
  ];

  for (const row of todayAgenda) {
    const target = others[row.patient];
    await createAppointment({
      patientId: target.patientId,
      professionalId: pros.andres.id,
      serviceId: services.fisio.id,
      roomCode: row.room,
      startsAt: at(0, row.time),
      durationMin: 60,
      status: row.status,
      paymentMode: row.paymentMode,
      sessionNumber: row.sessionNumber,
      sessionTotal: row.sessionTotal,
      note: row.note,
      amount: 650,
      paid: row.paymentMode === "ONLINE" || row.status === "COMPLETED",
      checkInAt: row.checkIn ? at(0, row.checkIn) : undefined,
      checkInMethod: row.checkIn ? "QR" : undefined,
    });
  }

  // --- Referencias que sustentan las etiquetas "Referido por …" de la agenda
  // (spec §8.1: Carlos Méndez viene de Medicina y Patricia Núñez de Nutrición).

  const referidos = [
    {
      patient: "Carlos Méndez",
      fromPro: pros.jorge,
      fromSpecialty: "MEDICINA",
      reason: "Esguince de tobillo grado II · rehabilitación funcional",
      diagnosis: "Esguince de tobillo grado II del ligamento peroneo astragalino anterior.",
      code: "S93.4",
      daysAgo: 9,
    },
    {
      patient: "Patricia Núñez",
      fromPro: pros.paula,
      fromSpecialty: "NUTRI",
      reason: "Actividad física de bajo impacto como parte del plan de peso",
      diagnosis: "Sobrepeso con baja tolerancia al esfuerzo; se requiere pauta supervisada.",
      code: "E66.9",
      daysAgo: 5,
    },
  ] as const;

  for (const ref of referidos) {
    const target = others[ref.patient];
    const record = await prisma.clinicalRecord.create({
      data: {
        patientId: target.patientId,
        specialty: ref.fromSpecialty,
        diagnosis: ref.diagnosis,
        diagnosisCode: ref.code,
        plan: "Derivación a Fisioterapia para manejo conjunto.",
      },
    });

    await prisma.referral.create({
      data: {
        patientId: target.patientId,
        fromProfessionalId: ref.fromPro.id,
        fromSpecialty: ref.fromSpecialty,
        toSpecialty: "FISIO",
        toProfessionalId: pros.andres.id,
        reason: ref.reason,
        sharedItems: JSON.stringify([
          {
            kind: "DIAGNOSIS",
            label: `Diagnóstico · ${ref.code}`,
            ids: [record.id],
          },
        ]),
        validity: "90D",
        status: "ACCEPTED",
        patientDecisionAt: at(-ref.daysAgo, "12:00"),
        acceptedAt: at(-ref.daysAgo, "12:30"),
        expiresAt: new Date(at(-ref.daysAgo, "12:00").getTime() + 90 * DAY_MS),
        createdAt: at(-ref.daysAgo, "11:45"),
      },
    });
  }

  // --- Volumen para Operación y Finanzas (últimos 35 días + semana próxima)

  const serviceList = [
    { service: services.fisio, pro: pros.sofiaT, room: "C4" },
    { service: services.nutri, pro: pros.diego, room: "C5" },
    { service: services.psico, pro: pros.ivan, room: "S1" },
    { service: services.medicina, pro: pros.elena, room: "C2" },
    { service: services.especialidades, pro: pros.ricardo, room: "C6" },
    { service: services.especialidades, pro: pros.monica, room: "C6" },
  ];
  const patientPool = Object.values(others);
  const hours = ["08:00", "09:00", "10:30", "12:00", "13:00", "16:00", "17:00", "18:00", "19:00"];

  // Generador determinista para que el seed sea reproducible.
  let rngState = 20261125;
  function rng(): number {
    rngState = (rngState * 1103515245 + 12345) % 2147483648;
    return rngState / 2147483648;
  }

  for (let dayOffset = -35; dayOffset <= 7; dayOffset++) {
    const date = new Date(todayMidnight.getTime() + dayOffset * DAY_MS);
    if (clinicWeekday(date) === 0) continue; // domingo cerrado

    const count = 3 + Math.floor(rng() * 4);
    for (let i = 0; i < count; i++) {
      const combo = serviceList[Math.floor(rng() * serviceList.length)];
      const patient = patientPool[Math.floor(rng() * patientPool.length)];
      const hour = hours[Math.floor(rng() * hours.length)];
      const roll = rng();

      const isPast = dayOffset < 0;
      const cancelled = roll > 0.86;
      const online = rng() > 0.38;

      const status = cancelled
        ? "CANCELLED"
        : isPast
          ? "COMPLETED"
          : online
            ? "CONFIRMED"
            : "PENDING_CONFIRMATION";

      await createAppointment({
        patientId: patient.patientId,
        professionalId: combo.pro.id,
        serviceId: combo.service.id,
        roomCode: combo.room,
        startsAt: at(dayOffset, hour),
        durationMin: combo.service.durationMin,
        status,
        paymentMode: online ? "ONLINE" : "AT_DESK",
        amount: cancelled ? 0 : combo.service.priceMXN,
        paid: !cancelled && (online || isPast),
        paymentMethod: online ? "CARD_ONLINE" : rng() > 0.5 ? "CASH" : "TERMINAL",
        // La cancelación ocurrió antes de la cita y nunca en el futuro.
        cancelledAt: cancelled
          ? new Date(
              Math.min(Date.now(), at(dayOffset, "07:00").getTime()) - 3_600_000,
            )
          : undefined,
        cancelReason: cancelled ? "Cancelada por el paciente" : undefined,
        checkInAt: isPast && !cancelled ? at(dayOffset, hour) : undefined,
        checkInMethod: isPast && !cancelled ? (rng() > 0.3 ? "QR" : "MANUAL") : undefined,
      });
    }
  }

  // ------------------------------------------------------- Expedientes
  console.info("· Expedientes clínicos…");

  const recFisio = await prisma.clinicalRecord.create({
    data: {
      patientId: mariana.patient.id,
      specialty: "FISIO",
      reason:
        "Dolor lumbar de 3 meses de evolución, irradiado a glúteo derecho, que aumenta al permanecer sentada.",
      background:
        "Trabajo de oficina 9 h al día. Sin cirugías previas. Sin antecedentes de trauma. Actividad física irregular.",
      examination:
        "EVA inicial 7/10. Flexión de tronco limitada a 18 cm del piso. Lasègue negativo bilateral. Fuerza de glúteo medio 4/5. Test de control motor lumbopélvico alterado.",
      diagnosis:
        "Lumbalgia mecánica inespecífica con déficit de control motor lumbopélvico.",
      plan: "12 sesiones de fisioterapia, 2 por semana. Programa domiciliario de control motor progresivo. Reeducación postural en el puesto de trabajo.",
      diagnosisCode: "M54.5",
    },
  });

  const recNutri = await prisma.clinicalRecord.create({
    data: {
      patientId: mariana.patient.id,
      specialty: "NUTRI",
      reason: "Control de peso para disminuir la carga lumbar.",
      background: "Sin enfermedades metabólicas conocidas. Hábito de comida fuera de casa 4 veces por semana.",
      examination: "Peso inicial 82.0 kg. Cintura 91 cm. Grasa corporal 31.5 %.",
      diagnosis: "Sobrepeso grado I con distribución abdominal.",
      plan: "Plan hipocalórico de 1,650 kcal con 110 g de proteína. Seguimiento quincenal con medición corporal.",
      diagnosisCode: "E66.9",
    },
  });

  const recPsico = await prisma.clinicalRecord.create({
    data: {
      patientId: mariana.patient.id,
      specialty: "PSICO",
      reason: "Estrés laboral y rumiación asociada al dolor crónico.",
      background: "Sin tratamiento psicológico previo. Red de apoyo familiar presente.",
      examination: "Ánimo eutímico con episodios de ansiedad anticipatoria.",
      diagnosis: "Reacción de adaptación con ansiedad, asociada a dolor crónico.",
      plan: "Terapia cognitivo-conductual, 10 sesiones. Registro de pensamientos y técnicas de regulación.",
    },
  });

  const recMedicina = await prisma.clinicalRecord.create({
    data: {
      patientId: mariana.patient.id,
      specialty: "MEDICINA",
      reason: "Valoración por dolor lumbar persistente.",
      background: "Sin alergias conocidas. Sin medicación crónica.",
      examination: "Signos vitales normales. Dolor a la palpación de musculatura paravertebral lumbar.",
      diagnosis: "Lumbalgia mecánica (M54.5).",
      plan: "Analgesia por 5 días, protección gástrica, suplementación de vitamina D y 12 sesiones de fisioterapia.",
      diagnosisCode: "M54.5",
    },
  });

  await prisma.clinicalRecord.create({
    data: {
      patientId: mariana.patient.id,
      specialty: "LABORATORIO",
      reason: "Estudios de control solicitados por Medicina general.",
    },
  });

  // --- Notas SOAP firmadas de Fisioterapia (sesiones 4 y 5)

  const notes = [
    {
      date: at(-14, "11:15"),
      subjective:
        "Refiere mejoría del dolor matutino. EVA 5/10. Tolera mejor la postura sentada con pausas cada hora.",
      objective:
        "Flexión de tronco a 12 cm del piso. Control motor lumbopélvico mejorado en puente de glúteo. Fuerza de glúteo medio 4+/5.",
      assessment:
        "Evolución favorable. Persiste déficit de resistencia en estabilizadores profundos.",
      plan: "Progresar a bird-dog con 3 series de 10 por lado. Mantener programa domiciliario diario.",
      painScore: 5,
    },
    {
      date: at(-7, "11:20"),
      subjective:
        "Dolor en descenso, EVA 4/10. Camina 20 minutos diarios sin molestia significativa.",
      objective:
        "Flexión de tronco a 8 cm del piso. Plancha frontal sostenida 30 s con buen control. Lasègue negativo.",
      assessment:
        "Continúa evolución favorable; se cumple el 80 % de la adherencia domiciliaria.",
      plan: "Agregar estiramiento de isquiotibiales. Preparar reintegro a actividad física de bajo impacto.",
      painScore: 4,
    },
  ];

  for (const note of notes) {
    const content = `${note.subjective}|${note.objective}|${note.assessment}|${note.plan}`;
    await prisma.progressNote.create({
      data: {
        recordId: recFisio.id,
        authorId: pros.andres.userId,
        subjective: note.subjective,
        objective: note.objective,
        assessment: note.assessment,
        plan: note.plan,
        painScore: note.painScore,
        signedAt: note.date,
        signatureHash: signatureOf(content, pros.andres.userId, note.date),
        createdAt: note.date,
      },
    });
  }

  // --- Documentos clínicos

  await prisma.clinicalDocument.createMany({
    data: [
      {
        recordId: recFisio.id,
        kind: "CLINICAL_DOC",
        title: "Valoración postural inicial",
        fileKey: "seed/valoracion-postural.pdf",
        mime: "application/pdf",
        uploadedBy: pros.andres.userId,
        issuedAt: at(-28, "11:00"),
      },
      {
        recordId: recFisio.id,
        kind: "PHOTO",
        title: "Fotografía clínica · vista lateral",
        fileKey: "seed/foto-lateral.jpg",
        mime: "image/jpeg",
        uploadedBy: pros.andres.userId,
        issuedAt: at(-28, "11:05"),
      },
      {
        recordId: recFisio.id,
        kind: "PHOTO",
        title: "Fotografía clínica · vista frontal",
        fileKey: "seed/foto-frontal.jpg",
        mime: "image/jpeg",
        uploadedBy: pros.andres.userId,
        issuedAt: at(-28, "11:06"),
      },
      {
        recordId: recFisio.id,
        kind: "CONSENT",
        title: "Consentimiento informado de fisioterapia",
        fileKey: "seed/consentimiento-fisio.pdf",
        mime: "application/pdf",
        uploadedBy: pros.andres.userId,
        issuedAt: at(-28, "10:50"),
      },
      {
        recordId: recMedicina.id,
        kind: "PRESCRIPTION",
        title: "Receta · lumbalgia",
        fileKey: "seed/receta-lumbalgia.pdf",
        mime: "application/pdf",
        uploadedBy: pros.jorge.userId,
        issuedAt: at(-22, "13:40"),
      },
      {
        recordId: recMedicina.id,
        kind: "INSTRUCTIONS",
        title: "Indicaciones de cuidado postural",
        fileKey: "seed/indicaciones-postural.pdf",
        mime: "application/pdf",
        uploadedBy: pros.jorge.userId,
        issuedAt: at(-22, "13:45"),
      },
      {
        recordId: recMedicina.id,
        kind: "CLINICAL_DOC",
        title: "Valoración ortopédica",
        fileKey: "seed/valoracion-ortopedica.pdf",
        mime: "application/pdf",
        uploadedBy: pros.ricardo.userId,
        issuedAt: at(-30, "17:00"),
      },
      {
        recordId: recMedicina.id,
        kind: "IMAGING",
        title: "Reporte de radiografía de columna lumbar",
        fileKey: "seed/rx-lumbar.pdf",
        mime: "application/pdf",
        uploadedBy: pros.ricardo.userId,
        issuedAt: at(-30, "18:10"),
      },
      {
        recordId: recMedicina.id,
        kind: "PRESCRIPTION",
        title: "Receta de suplementación",
        fileKey: "seed/receta-suplementacion.pdf",
        mime: "application/pdf",
        uploadedBy: pros.elena.userId,
        issuedAt: at(-45, "11:30"),
      },
      {
        recordId: recMedicina.id,
        kind: "CLINICAL_DOC",
        title: "Constancia de incapacidad",
        fileKey: "seed/constancia-incapacidad.pdf",
        mime: "application/pdf",
        uploadedBy: pros.jorge.userId,
        issuedAt: at(-22, "13:50"),
      },
    ],
  });

  // --- Receta vigente (spec §7.8)

  const prescriptionIssued = at(-22, "13:35");
  const prescriptionItems = [
    {
      drug: "Naproxeno 250 mg",
      dose: "1 tableta",
      frequency: "cada 12 horas",
      duration: "5 días",
      notes: "Tomar con alimentos",
    },
    {
      drug: "Omeprazol 20 mg",
      dose: "1 cápsula",
      frequency: "cada 24 horas",
      duration: "5 días",
      notes: "En ayunas",
    },
    {
      drug: "Vitamina D3 1,000 UI",
      dose: "1 cápsula",
      frequency: "cada 24 horas",
      duration: "3 meses",
      notes: "Con el desayuno",
    },
  ];

  await prisma.prescription.create({
    data: {
      recordId: recMedicina.id,
      professionalId: pros.jorge.id,
      items: JSON.stringify(prescriptionItems),
      indications:
        "Continuar fisioterapia según indicación. Evitar cargar peso mayor a 5 kg. Acudir a revisión si el dolor aumenta.",
      issuedAt: prescriptionIssued,
      validUntil: new Date(prescriptionIssued.getTime() + 30 * DAY_MS),
      signatureHash: signatureOf(
        JSON.stringify(prescriptionItems),
        pros.jorge.userId,
        prescriptionIssued,
      ),
    },
  });

  await prisma.instruction.create({
    data: {
      recordId: recFisio.id,
      rows: JSON.stringify([
        { indication: "Calor local en zona lumbar", frequency: "15 min, 2 veces al día" },
        { indication: "Caminata a ritmo cómodo", frequency: "20 min diarios" },
        { indication: "Evitar cargar más de 5 kg", frequency: "Durante todo el tratamiento" },
        { indication: "Pausas activas en el trabajo", frequency: "Cada hora, 2 min" },
      ]),
      observations:
        "Suspender cualquier ejercicio que provoque dolor irradiado por debajo de la rodilla y avisar por el chat.",
      sentAt: at(-28, "11:30"),
      createdAt: at(-28, "11:30"),
    },
  });

  await prisma.instruction.create({
    data: {
      recordId: recNutri.id,
      rows: JSON.stringify([
        { indication: "Tomar 2 litros de agua", frequency: "A lo largo del día" },
        { indication: "Registrar cada comida con foto", frequency: "Diario" },
        { indication: "Caminar después de la comida", frequency: "15 min" },
      ]),
      observations:
        "Si un día no alcanzas la meta de proteína, compénsalo en la siguiente comida, no al día siguiente.",
      sentAt: at(-12, "18:10"),
      createdAt: at(-12, "18:10"),
    },
  });

  await prisma.instruction.create({
    data: {
      recordId: recPsico.id,
      rows: JSON.stringify([
        { indication: "Práctica de respiración 4-7-8", frequency: "2 veces al día" },
        { indication: "Registro de pensamientos", frequency: "Al terminar la jornada" },
      ]),
      observations:
        "Si aparece una noche de insomnio, retoma la rutina al día siguiente sin juzgarte.",
      sentAt: at(-7, "13:05"),
      createdAt: at(-7, "13:05"),
    },
  });

  // ------------------------------------------------------- Fisioterapia
  console.info("· Programa de ejercicios…");

  const exerciseSpecs = [
    {
      name: "Puente de glúteo",
      videoKey: "seed/puente-de-gluteo.mp4",
      durationLabel: "0:45",
      instructions:
        "Acuéstate boca arriba con las rodillas flexionadas. Aprieta los glúteos y eleva la cadera hasta alinear hombro, cadera y rodilla. Baja despacio sin arquear la espalda.",
      tint: "ice",
      sets: 3,
      repsOrTime: "12 reps",
      rest: "45 s",
      adherence: 92,
    },
    {
      name: "Gato-camello",
      videoKey: "seed/gato-camello.mp4",
      durationLabel: "0:40",
      instructions:
        "En cuatro puntos, alterna entre arquear y redondear la espalda acompañando la respiración. Movimiento lento y sin forzar el rango.",
      tint: "ice",
      sets: 2,
      repsOrTime: "10 reps",
      rest: "Ritmo lento",
      rhythm: "Lento",
      adherence: 88,
    },
    {
      name: "Bird-dog",
      videoKey: "seed/bird-dog.mp4",
      durationLabel: "1:05",
      instructions:
        "En cuatro puntos, extiende brazo y pierna contrarios manteniendo la pelvis estable. Imagina sostener un vaso de agua en la espalda baja.",
      tint: "ice",
      sets: 3,
      repsOrTime: "10 reps por lado",
      rest: "30 s",
      side: "Alterno",
      adherence: 64,
    },
    {
      name: "Plancha frontal",
      videoKey: "seed/plancha-frontal.mp4",
      durationLabel: "0:50",
      instructions:
        "Apoya antebrazos y puntas de los pies. Mantén una línea recta de cabeza a talones activando el abdomen. No dejes caer la cadera.",
      tint: "ice",
      sets: 3,
      repsOrTime: "30 s",
      rest: "45 s",
      adherence: 58,
    },
    {
      name: "Estiramiento de isquiotibiales",
      videoKey: "seed/estiramiento-isquiotibiales.mp4",
      durationLabel: "0:35",
      instructions:
        "Acostada, sujeta el muslo y extiende la rodilla hasta sentir un estiramiento tolerable en la parte posterior del muslo. Respira y mantén.",
      tint: "ice",
      sets: 3,
      repsOrTime: "30 s por pierna",
      rest: "Sin descanso",
      side: "Por pierna",
      adherence: 80,
    },
  ];

  const program = await prisma.exerciseProgram.create({
    data: {
      recordId: recFisio.id,
      name: "Rehabilitación lumbar",
      weekCurrent: 4,
      weekTotal: 8,
      estimatedMinutes: 20,
    },
  });

  const exerciseIds: string[] = [];
  for (const [index, spec] of exerciseSpecs.entries()) {
    const exercise = await prisma.exercise.create({
      data: {
        name: spec.name,
        videoKey: spec.videoKey,
        durationLabel: spec.durationLabel,
        instructions: spec.instructions,
        tint: spec.tint,
      },
    });
    exerciseIds.push(exercise.id);
    await prisma.programExercise.create({
      data: {
        programId: program.id,
        exerciseId: exercise.id,
        sets: spec.sets,
        repsOrTime: spec.repsOrTime,
        rest: spec.rest,
        rhythm: spec.rhythm ?? null,
        side: spec.side ?? null,
        order: index,
      },
    });
  }

  // Las claves de día son las de la clínica, iguales a las que usa la app.
  const dayKeyOf = dayKey;

  // Adherencia histórica de 21 días, calibrada al porcentaje de cada ejercicio.
  for (const [index, spec] of exerciseSpecs.entries()) {
    for (let back = 1; back <= 21; back++) {
      if (rng() * 100 > spec.adherence) continue;
      await prisma.exerciseLog.create({
        data: {
          patientId: mariana.patient.id,
          programId: program.id,
          exerciseId: exerciseIds[index],
          day: dayKeyOf(new Date(todayMidnight.getTime() - back * DAY_MS)),
          done: true,
        },
      });
    }
  }

  // Hoy: los dos primeros ejercicios ya están hechos (spec §15).
  for (const exerciseId of exerciseIds.slice(0, 2)) {
    await prisma.exerciseLog.create({
      data: {
        patientId: mariana.patient.id,
        programId: program.id,
        exerciseId,
        day: dayKeyOf(todayMidnight),
        done: true,
      },
    });
  }

  // --------------------------------------------------------- Nutrición
  console.info("· Plan alimenticio y diario…");

  const menuA = [
    { mealType: "DESAYUNO", dish: "Avena con frutos rojos y nueces", portion: "1 taza + 1/2 taza de fruta", kcal: 380, imageKey: "seed/plato-avena.jpg" },
    { mealType: "COLACION_AM", dish: "Yogur griego natural con chía", portion: "150 g", kcal: 160, imageKey: "seed/plato-yogur.jpg" },
    { mealType: "COMIDA", dish: "Pechuga a la plancha, arroz integral y ensalada", portion: "150 g + 1/2 taza + ensalada libre", kcal: 560, imageKey: "seed/plato-pechuga.jpg" },
    { mealType: "COLACION_PM", dish: "Manzana con almendras", portion: "1 pieza + 12 almendras", kcal: 210, imageKey: "seed/plato-manzana.jpg" },
    { mealType: "CENA", dish: "Tostadas de atún con aguacate", portion: "2 tostadas", kcal: 340, imageKey: "seed/plato-atun.jpg" },
  ];
  const menuB = [
    { mealType: "DESAYUNO", dish: "Huevos a la mexicana con tortilla", portion: "2 huevos + 1 tortilla", kcal: 390, imageKey: "seed/plato-huevos.jpg" },
    { mealType: "COLACION_AM", dish: "Pepino y jícama con limón", portion: "1 taza", kcal: 90, imageKey: "seed/plato-pepino.jpg" },
    { mealType: "COMIDA", dish: "Pescado al horno, quinoa y verduras", portion: "150 g + 1/2 taza", kcal: 540, imageKey: "seed/plato-pescado.jpg" },
    { mealType: "COLACION_PM", dish: "Licuado de plátano", portion: "250 ml", kcal: 220, imageKey: "seed/plato-licuado.jpg" },
    { mealType: "CENA", dish: "Sopa de verduras y quesadilla de panela", portion: "1 tazón + 1 quesadilla", kcal: 350, imageKey: "seed/plato-sopa.jpg" },
  ];

  await prisma.nutritionPlan.create({
    data: {
      recordId: recNutri.id,
      week: 6,
      dailyKcal: 1650,
      proteinG: 110,
      waterL: 2,
      days: JSON.stringify(
        Array.from({ length: 7 }, (_, i) => (i % 2 === 0 ? menuA : menuB)),
      ),
    },
  });

  await prisma.mealPhoto.createMany({
    data: [
      {
        patientId: mariana.patient.id,
        mealType: "DESAYUNO",
        photoKey: "seed/comida-desayuno.jpg",
        takenAt: minutesAgo(190),
        status: "REVIEWED",
        feedback: "¡Buen balance! Agrega una fruta para completar la fibra del día.",
        reviewedBy: pros.paula.userId,
        reviewedAt: minutesAgo(140),
      },
      {
        patientId: mariana.patient.id,
        mealType: "COLACION_AM",
        photoKey: "seed/comida-colacion.jpg",
        takenAt: minutesAgo(95),
        status: "REVIEWED",
        feedback: "Porción correcta. Recuerda tomar agua entre comidas.",
        reviewedBy: pros.paula.userId,
        reviewedAt: minutesAgo(70),
      },
    ],
  });

  // ------------------------------------------------ Evolución y mediciones

  const painSeries = [7, 6.5, 5.5, 5, 4, 3];
  const weightSeries = [82.0, 81.1, 80.2, 79.0, 78.3, 77.4];
  const wellbeingSeries = [5, 5.5, 6, 6.5, 7.5, 8];

  for (let week = 0; week < 6; week++) {
    const date = new Date(todayMidnight.getTime() - (5 - week) * 7 * DAY_MS);
    await prisma.wellbeingLog.createMany({
      data: [
        { patientId: mariana.patient.id, date, metric: "PAIN_EVA", value: painSeries[week] },
        { patientId: mariana.patient.id, date, metric: "WEIGHT", value: weightSeries[week] },
        { patientId: mariana.patient.id, date, metric: "WELLBEING", value: wellbeingSeries[week] },
      ],
    });
    await prisma.bodyMeasurement.create({
      data: {
        patientId: mariana.patient.id,
        date,
        weightKg: weightSeries[week],
        waistCm: 91 - week,
        hipCm: 104 - week * 0.6,
        bodyFatPct: 31.5 - week * 0.42,
        source: week === 5 ? "PROFESSIONAL" : "PATIENT",
      },
    });
  }

  // -------------------------------------------------------- Psicología
  console.info("· Buzón de psicología…");

  await prisma.therapyResource.createMany({
    data: [
      {
        recordId: recPsico.id,
        type: "EXERCISE",
        title: "Respiración 4-7-8",
        body:
          "Una técnica breve para bajar la activación cuando notes tensión. Inhala 4 segundos, sostén 7 y exhala 8. Repite el ciclo 4 veces, idealmente antes de dormir o cuando el dolor aumente.",
        interactive: "BREATHING_478",
        sentAt: at(-1, "19:00"),
      },
      {
        recordId: recPsico.id,
        type: "ACTIVITY",
        title: "Registro de pensamientos · 3 días",
        body:
          "Durante tres días, anota una situación que te generó malestar, el pensamiento automático que apareció y una alternativa más justa. No busques la respuesta perfecta: busca una más amable.",
        dueAt: at(daysToNext(3), "12:00"),
        sentAt: at(-1, "19:05"),
      },
      {
        recordId: recPsico.id,
        type: "REFLECTION",
        title: "Avanzar no es lo mismo que hacerlo perfecto",
        body:
          "En la última sesión hablamos de la exigencia. Te dejo esta idea: el progreso sostenido casi nunca se ve espectacular desde dentro. Si hoy hiciste dos de cinco ejercicios, eso también es avanzar.",
        sentAt: at(-8, "18:30"),
        readAt: at(-8, "21:10"),
        favorite: true,
      },
      {
        recordId: recPsico.id,
        type: "PDF",
        title: "Guía de higiene del sueño",
        body:
          "Material de apoyo con las pautas que revisamos: horarios estables, exposición a luz natural y rutina de desconexión 60 minutos antes de dormir.",
        fileKey: "seed/higiene-sueno.pdf",
        sentAt: at(-15, "17:45"),
        readAt: at(-14, "08:20"),
      },
    ],
  });

  for (let back = 0; back < 14; back++) {
    const date = new Date(todayMidnight.getTime() - back * DAY_MS);
    if (back === 0) continue; // hoy aún no registra su ánimo
    await prisma.moodLog.create({
      data: {
        patientId: mariana.patient.id,
        day: dayKeyOf(date),
        level: Math.min(4, Math.max(0, 2 + Math.round((14 - back) / 6) - (rng() > 0.75 ? 1 : 0))),
      },
    });
  }

  // ------------------------------------------------------ Laboratorio
  console.info("· Laboratorio…");

  const quimicaValues = [
    { analyte: "Glucosa", value: "92", unit: "mg/dL", refRange: "70 – 99", flag: "NORMAL" },
    { analyte: "Colesterol total", value: "212", unit: "mg/dL", refRange: "< 200", flag: "HIGH" },
    { analyte: "Triglicéridos", value: "138", unit: "mg/dL", refRange: "< 150", flag: "NORMAL" },
    { analyte: "Ácido úrico", value: "5.1", unit: "mg/dL", refRange: "2.4 – 6.0", flag: "NORMAL" },
  ];

  const quimica = await prisma.labStudy.create({
    data: {
      patientId: mariana.patient.id,
      name: "Química sanguínea 24 elementos",
      orderedById: pros.jorge.id,
      sampleTakenAt: at(-2, "08:15"),
      stage: "READY",
      validatedAt: minutesAgo(40),
      values: JSON.stringify(quimicaValues),
      notifyPatient: true,
    },
  });

  // El informe firmado que entrega el laboratorio (spec §9.6). Es un PDF real
  // para que la demostración se pueda abrir sin adjuntar nada antes.
  await attachLabReport({
    study: quimica,
    patientName: mariana.user.name,
    patientFolio: mariana.patient.folio,
    orderedBy: "Dr. Jorge Salinas",
    uploadedBy: labUser.id,
    values: quimicaValues,
  });

  await prisma.labStudy.create({
    data: {
      patientId: mariana.patient.id,
      name: "Biometría hemática",
      orderedById: pros.jorge.id,
      sampleTakenAt: at(-2, "08:15"),
      stage: "READY",
      validatedAt: at(-1, "15:20"),
      values: JSON.stringify([
        { analyte: "Hemoglobina", value: "13.6", unit: "g/dL", refRange: "12.0 – 16.0", flag: "NORMAL" },
        { analyte: "Leucocitos", value: "6.8", unit: "mil/µL", refRange: "4.5 – 11.0", flag: "NORMAL" },
        { analyte: "Plaquetas", value: "254", unit: "mil/µL", refRange: "150 – 450", flag: "NORMAL" },
      ]),
      notifyPatient: true,
      seenByPatientAt: at(-1, "20:00"),
    },
  });

  await prisma.labStudy.create({
    data: {
      patientId: mariana.patient.id,
      name: "Vitamina D (25-OH)",
      orderedById: pros.elena.id,
      sampleTakenAt: at(-2, "08:15"),
      stage: "READY",
      validatedAt: at(-1, "16:00"),
      values: JSON.stringify([
        { analyte: "Vitamina D 25-OH", value: "21", unit: "ng/mL", refRange: "30 – 100", flag: "LOW" },
      ]),
      notifyPatient: true,
      seenByPatientAt: at(-1, "20:02"),
    },
  });

  await prisma.labStudy.create({
    data: {
      patientId: mariana.patient.id,
      name: "Perfil tiroideo",
      orderedById: pros.elena.id,
      sampleTakenAt: at(-1, "08:05"),
      stage: "VALIDATION",
      estimatedAt: at(1, "14:00"),
      values: JSON.stringify([]),
      notifyPatient: true,
    },
  });

  // Estudios de otros pacientes en las etapas restantes, para que la cola del
  // panel de laboratorio muestre las cuatro (spec §6.5).
  await prisma.labStudy.createMany({
    data: [
      {
        patientId: others["Ana Fuentes"].patientId,
        name: "Biometría hemática",
        orderedById: pros.elena.id,
        stage: "SAMPLE",
        estimatedAt: at(1, "12:00"),
        values: "[]",
        notifyPatient: true,
      },
      {
        patientId: others["Carlos Méndez"].patientId,
        name: "Química sanguínea 24 elementos",
        orderedById: pros.jorge.id,
        sampleTakenAt: minutesAgo(180),
        stage: "ANALYSIS",
        estimatedAt: at(1, "10:00"),
        values: "[]",
        notifyPatient: true,
      },
      {
        patientId: others["Roberto Gil"].patientId,
        name: "Perfil de lípidos",
        orderedById: pros.jorge.id,
        sampleTakenAt: minutesAgo(300),
        stage: "ANALYSIS",
        estimatedAt: at(2, "10:00"),
        values: "[]",
        notifyPatient: false,
      },
      {
        patientId: others["Elena Duarte"].patientId,
        name: "Examen general de orina",
        orderedById: pros.elena.id,
        sampleTakenAt: minutesAgo(400),
        stage: "VALIDATION",
        estimatedAt: at(1, "09:00"),
        values: "[]",
        notifyPatient: true,
      },
    ],
  });

  // --------------------------------------------------------- Farmacia
  console.info("· Farmacia…");

  const products = [
    { name: "Naproxeno", presentation: "250 mg · 30 tabletas", priceMXN: 89, category: "DOLOR", requiresPrescription: true, stock: 34, imageKey: "seed/producto-naproxeno.jpg" },
    { name: "Omeprazol", presentation: "20 mg · 14 cápsulas", priceMXN: 65, category: "DIGESTIVO", requiresPrescription: false, stock: 52, imageKey: "seed/producto-omeprazol.jpg" },
    { name: "Vitamina D3", presentation: "1,000 UI · 60 cápsulas", priceMXN: 189, category: "VITAMINAS", requiresPrescription: false, stock: 28, imageKey: "seed/producto-vitamina-d3.jpg" },
    { name: "Paracetamol", presentation: "500 mg · 20 tabletas", priceMXN: 35, category: "DOLOR", requiresPrescription: false, stock: 80, imageKey: "seed/producto-paracetamol.jpg" },
    { name: "Suero oral", presentation: "625 ml · sabor coco", priceMXN: 32, category: "DIGESTIVO", requiresPrescription: false, stock: 46, imageKey: "seed/producto-suero-oral.jpg" },
    { name: "Pregabalina", presentation: "75 mg · 28 cápsulas", priceMXN: 612, category: "DOLOR", requiresPrescription: true, stock: 0, imageKey: "seed/producto-pregabalina.jpg" },
  ];

  for (const product of products) {
    await prisma.product.create({ data: product });
  }

  await prisma.specialRequest.create({
    data: {
      patientId: mariana.patient.id,
      description: "Pregabalina 75 mg · 28 cápsulas",
      qty: 1,
      urgency: "NEXT_DAY",
      status: "QUOTED",
      quotePrice: 612,
      quoteAvailability: "Disponible con proveedor",
      quoteDelivery: "Mañana antes de las 14:00",
      quotedBy: "Farmacia Salud Vital",
      quotedAt: minutesAgo(80),
      expiresAt: at(3, "23:59"),
      createdAt: at(-1, "16:40"),
    },
  });

  // Otra solicitud sin responder, para que la bandeja de farmacia tenga trabajo.
  await prisma.specialRequest.create({
    data: {
      patientId: others["Roberto Gil"].patientId,
      description: "Diclofenaco gel 1% · tubo de 60 g",
      qty: 2,
      urgency: "SAME_DAY",
      status: "SENT",
      expiresAt: at(2, "23:59"),
      createdAt: minutesAgo(50),
    },
  });

  // --- Pedidos en distintas etapas, para la cola del panel de farmacia

  const catalogo = await prisma.product.findMany();
  const porNombre = (nombre: string) =>
    catalogo.find((p) => p.name === nombre)!;

  let pedidoSeq = 2040;

  async function createOrder(input: {
    patientId: string;
    lines: { name: string; qty: number; unitPrice: number; productId?: string }[];
    fulfillment: "PICKUP" | "HOME";
    status: string;
    minutesAgo: number;
    address?: string;
    deliveryWindow?: string;
    pickedUp?: boolean;
  }) {
    const subtotal = input.lines.reduce(
      (sum, l) => sum + l.unitPrice * l.qty,
      0,
    );
    const shippingFee = input.fulfillment === "HOME" ? 49 : 0;
    const createdAt = minutesAgo(input.minutesAgo);

    const order = await prisma.pharmacyOrder.create({
      data: {
        folio: `F-${pedidoSeq++}`,
        patientId: input.patientId,
        lines: JSON.stringify(input.lines),
        fulfillment: input.fulfillment,
        shippingFee,
        address: input.address ?? null,
        deliveryWindow: input.deliveryWindow ?? null,
        status: input.status,
        total: subtotal + shippingFee,
        qrNonce: nonce(),
        pickedUpAt: input.pickedUp ? minutesAgo(input.minutesAgo - 20) : null,
        createdAt,
        updatedAt: createdAt,
      },
    });

    await prisma.payment.create({
      data: {
        pharmacyOrderId: order.id,
        amount: subtotal + shippingFee,
        method: "CARD_ONLINE",
        provider: "mock",
        providerRef: `ch_seed_${nonce().slice(0, 10)}`,
        status: "PAID",
        reconciliationStatus: "RECONCILED",
        paidAt: createdAt,
        createdAt,
      },
    });

    return order;
  }

  await createOrder({
    patientId: others["Ana Fuentes"].patientId,
    lines: [
      { name: "Paracetamol 500 mg · 20 tabletas", qty: 1, unitPrice: 35, productId: porNombre("Paracetamol").id },
      { name: "Suero oral 625 ml · sabor coco", qty: 2, unitPrice: 32, productId: porNombre("Suero oral").id },
    ],
    fulfillment: "PICKUP",
    status: "PAID",
    minutesAgo: 25,
  });

  await createOrder({
    patientId: others["Luis Ortega"].patientId,
    lines: [
      { name: "Vitamina D3 1,000 UI · 60 cápsulas", qty: 1, unitPrice: 189, productId: porNombre("Vitamina D3").id },
    ],
    fulfillment: "HOME",
    status: "PREPARING",
    minutesAgo: 70,
    address: "Río Nazas 310, Col. Del Valle",
    deliveryWindow: "Hoy de 16:00 a 19:00",
  });

  await createOrder({
    patientId: others["Sofía Ibarra"].patientId,
    lines: [
      { name: "Omeprazol 20 mg · 14 cápsulas", qty: 1, unitPrice: 65, productId: porNombre("Omeprazol").id },
    ],
    fulfillment: "PICKUP",
    status: "READY_FOR_PICKUP",
    minutesAgo: 140,
  });

  await createOrder({
    patientId: mariana.patient.id,
    lines: [
      { name: "Naproxeno 250 mg · 30 tabletas", qty: 1, unitPrice: 89, productId: porNombre("Naproxeno").id },
      { name: "Omeprazol 20 mg · 14 cápsulas", qty: 1, unitPrice: 65, productId: porNombre("Omeprazol").id },
    ],
    fulfillment: "PICKUP",
    status: "PICKED_UP",
    minutesAgo: 60 * 24 * 3,
    pickedUp: true,
  });

  // ------------------------------------------------------- Promociones
  console.info("· Promociones…");

  await prisma.promotion.createMany({
    data: [
      {
        title: "20% en tu primera valoración nutricional",
        subtitle: "Plan personalizado y medición corporal incluida",
        tag: "Nutrición",
        ctaText: "Agendar ahora",
        ctaTarget: "/app/agendar?servicio=nutricion",
        bgColor: "#0E3B52",
        startsAt: at(-10, "00:00"),
        endsAt: at(20, "23:59"),
        audience: "ALL",
        branchIds: branch.id,
        status: "PUBLISHED",
        views: 1284,
        clicks: 173,
      },
      {
        title: "Fisioterapia deportiva y readaptación",
        subtitle: "Nuevo servicio con Lic. Sofía Treviño",
        tag: "Nuevo servicio",
        ctaText: "Conocer más",
        ctaTarget: "/app/agendar?servicio=fisioterapia",
        bgColor: "#2F5BA8",
        startsAt: at(-5, "00:00"),
        endsAt: at(25, "23:59"),
        audience: "ACTIVE_FISIO",
        branchIds: branch.id,
        status: "PUBLISHED",
        views: 642,
        clicks: 98,
      },
      {
        title: "Check-up anual con 15% de descuento",
        subtitle: "Perfil completo con resultados en 24 horas",
        tag: "Laboratorio",
        ctaText: "Agendar estudio",
        ctaTarget: "/app/agendar?servicio=laboratorio",
        bgColor: "#1C5470",
        startsAt: at(-3, "00:00"),
        endsAt: at(30, "23:59"),
        audience: "ALL",
        branchIds: branch.id,
        status: "PUBLISHED",
        views: 930,
        clicks: 142,
      },
      {
        title: "Envío gratis en farmacia los martes",
        subtitle: "En pedidos mayores a $300 dentro de la ciudad",
        tag: "Farmacia",
        ctaText: "Ver catálogo",
        ctaTarget: "/app/farmacia",
        bgColor: "#0F7A5E",
        startsAt: at(7, "00:00"),
        endsAt: at(37, "23:59"),
        audience: "ALL",
        branchIds: branch.id,
        status: "SCHEDULED",
        views: 0,
        clicks: 0,
      },
      {
        title: "Semana de la salud mental",
        subtitle: "Sesiones de valoración con costo preferencial",
        tag: "Psicología",
        ctaText: "Ver detalles",
        ctaTarget: "/app/agendar?servicio=psicologia",
        bgColor: "#0E3B52",
        startsAt: at(-40, "00:00"),
        endsAt: at(-12, "23:59"),
        audience: "ALL",
        branchIds: branch.id,
        status: "ENDED",
        views: 2110,
        clicks: 305,
      },
    ],
  });

  // -------------------------------------------------------------- Chat
  console.info("· Conversaciones…");

  const threadFisio = await prisma.chatThread.create({
    data: {
      patientId: mariana.patient.id,
      professionalId: pros.andres.id,
      specialty: "FISIO",
    },
  });

  await prisma.chatMessage.createMany({
    data: [
      {
        threadId: threadFisio.id,
        senderId: pros.andres.userId,
        text: "Hola Mariana, ¿cómo amaneciste de la espalda hoy?",
        sentAt: at(-1, "08:40"),
        readAt: at(-1, "08:55"),
      },
      {
        threadId: threadFisio.id,
        senderId: mariana.user.id,
        text: "Mucho mejor, el dolor bajó bastante. Solo siento tensión al final del día.",
        sentAt: at(-1, "08:56"),
        readAt: at(-1, "09:02"),
      },
      {
        threadId: threadFisio.id,
        senderId: pros.andres.userId,
        text: "Excelente señal. Agrega el estiramiento de isquiotibiales por la tarde y me cuentas mañana.",
        sentAt: at(-1, "09:03"),
        readAt: at(-1, "09:30"),
      },
      {
        threadId: threadFisio.id,
        senderId: pros.andres.userId,
        kind: "EXERCISE_CARD",
        exerciseId: exerciseIds[4],
        text: "Estiramiento de isquiotibiales",
        sentAt: at(-1, "09:04"),
        readAt: at(-1, "09:30"),
      },
      {
        threadId: threadFisio.id,
        senderId: mariana.user.id,
        text: "Perfecto, lo agrego hoy. Nos vemos mañana en la sesión.",
        sentAt: minutesAgo(205),
      },
    ],
  });

  const threadNutri = await prisma.chatThread.create({
    data: {
      patientId: mariana.patient.id,
      professionalId: pros.paula.id,
      specialty: "NUTRI",
    },
  });

  await prisma.chatMessage.createMany({
    data: [
      {
        threadId: threadNutri.id,
        senderId: mariana.user.id,
        text: "Hola Paula, subí la foto del desayuno.",
        sentAt: minutesAgo(185),
        readAt: minutesAgo(145),
      },
      // Un adjunto real en el hilo, para ver la burbuja con imagen (§7.11).
      {
        threadId: threadNutri.id,
        senderId: mariana.user.id,
        kind: "ATTACHMENT",
        text: "Esta es la etiqueta del yogur que compré, ¿me sirve?",
        attachmentKey: "seed/comida-colacion.jpg",
        attachmentMime: "image/jpeg",
        sentAt: minutesAgo(150),
        readAt: minutesAgo(145),
      },
      {
        threadId: threadNutri.id,
        senderId: pros.paula.userId,
        text: "Ya la vi, ¡buen balance! Agrega una fruta para completar la fibra del día.",
        sentAt: minutesAgo(138),
      },
    ],
  });

  // -------------------------------------------------------- Referencias
  console.info("· Referencias internas…");

  const fisioNotes = await prisma.progressNote.findMany({
    where: { recordId: recFisio.id },
    select: { id: true },
  });
  const posturalDoc = await prisma.clinicalDocument.findFirst({
    where: { recordId: recFisio.id, title: { contains: "postural" } },
    select: { id: true },
  });

  // Pendiente de autorización: Fisioterapia → Nutrición (spec §15)
  await prisma.referral.create({
    data: {
      patientId: mariana.patient.id,
      fromProfessionalId: pros.andres.id,
      fromSpecialty: "FISIO",
      toSpecialty: "NUTRI",
      toProfessionalId: pros.paula.id,
      reason: "Control de peso para disminuir carga lumbar",
      sharedItems: JSON.stringify([
        { kind: "DIAGNOSIS", label: "Diagnóstico fisioterapéutico · Historia clínica", ids: [recFisio.id] },
        { kind: "PROGRESS_NOTES", label: `Notas de evolución · ${fisioNotes.length} notas`, ids: fisioNotes.map((n) => n.id) },
        { kind: "POSTURAL_ASSESSMENT", label: "Valoración postural · PDF", ids: posturalDoc ? [posturalDoc.id] : [] },
      ]),
      validity: "90D",
      status: "AWAITING_PATIENT",
      createdAt: minutesAgo(70),
    },
  });

  const medicineDocs = await prisma.clinicalDocument.findMany({
    where: { recordId: recMedicina.id },
    select: { id: true },
  });
  const labStudy = await prisma.labStudy.findFirst({
    where: { patientId: mariana.patient.id, name: { contains: "Química" } },
    select: { id: true },
  });

  // Ya autorizadas: Medicina → Fisio y Laboratorio → Fisio
  await prisma.referral.create({
    data: {
      patientId: mariana.patient.id,
      fromProfessionalId: pros.jorge.id,
      fromSpecialty: "MEDICINA",
      toSpecialty: "FISIO",
      toProfessionalId: pros.andres.id,
      reason: "Lumbalgia mecánica M54.5 · indicación de 12 sesiones",
      sharedItems: JSON.stringify([
        { kind: "DIAGNOSIS", label: "Diagnóstico M54.5", ids: [recMedicina.id] },
        { kind: "PRESCRIPTIONS", label: "Receta de analgesia", ids: medicineDocs.slice(0, 1).map((d) => d.id) },
      ]),
      validity: "90D",
      status: "ACCEPTED",
      patientDecisionAt: at(-22, "14:00"),
      acceptedAt: at(-22, "15:30"),
      expiresAt: new Date(at(-22, "14:00").getTime() + 90 * DAY_MS),
      createdAt: at(-22, "13:55"),
    },
  });

  await prisma.referral.create({
    data: {
      patientId: mariana.patient.id,
      fromProfessionalId: pros.jorge.id,
      fromSpecialty: "LABORATORIO",
      toSpecialty: "FISIO",
      toProfessionalId: pros.andres.id,
      reason: "Química sanguínea para valoración metabólica",
      sharedItems: JSON.stringify([
        { kind: "LAB_RESULTS", label: "Química sanguínea · 1 estudio", ids: labStudy ? [labStudy.id] : [] },
      ]),
      validity: "90D",
      status: "ACCEPTED",
      patientDecisionAt: at(-2, "10:00"),
      acceptedAt: at(-2, "10:30"),
      expiresAt: new Date(at(-2, "10:00").getTime() + 90 * DAY_MS),
      createdAt: at(-2, "09:50"),
    },
  });

  // ---------------------------------------------------- Notificaciones

  await prisma.notification.createMany({
    data: [
      {
        userId: mariana.user.id,
        type: "LAB_READY",
        title: "Tus resultados están listos",
        body: "Química sanguínea 24 elementos, validada hoy.",
        link: "/app/laboratorio",
        channels: "INAPP,PUSH",
        createdAt: minutesAgo(35),
      },
      {
        userId: mariana.user.id,
        type: "REFERRAL_PENDING",
        title: "Una referencia necesita tu autorización",
        body: "Fisioterapia quiere compartir información con Nutrición.",
        link: "/app/salud",
        channels: "INAPP,PUSH",
        createdAt: minutesAgo(62),
      },
      {
        userId: mariana.user.id,
        type: "THERAPY_RESOURCE",
        title: "Nueva actividad de tu terapeuta",
        body: "Registro de pensamientos · 3 días",
        link: "/app/salud/psicologia",
        channels: "INAPP,PUSH",
        createdAt: at(-1, "19:05"),
      },
    ],
  });

  // ------------------------------------- Catálogo de Fisioterapia (PROET)

  /*
   * Va al final: las plantillas apuntan a ejercicios, y los cinco ejercicios
   * de la rutina de ejemplo ya existen a estas alturas. El sembrador reconoce
   * por nombre los que ya están, así que no los duplica.
   */
  await seedCatalogoFisio(prisma);

  // ------------------------------------------------------------ Resumen

  const counts = {
    usuarios: await prisma.user.count(),
    pacientes: await prisma.patient.count(),
    profesionales: await prisma.professional.count(),
    citas: await prisma.appointment.count(),
    pagos: await prisma.payment.count(),
    ejercicios: await prisma.exercise.count(),
    plantillas: await prisma.routineTemplate.count(),
  };

  console.info("\n✔ Seed completo");
  console.table(counts);
  console.info(`\nContraseña de todas las cuentas demo: ${DEMO_PASSWORD}`);
  console.info("Paciente principal: mariana@example.com");
  console.info("Fisioterapeuta:     andres.rivas@saludvital.mx");
  console.info("Recepción:          recepcion@saludvital.mx");
  console.info("Dirección:          direccion@saludvital.mx\n");
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
