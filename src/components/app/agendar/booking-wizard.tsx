"use client";

import { useRouter } from "next/navigation";
import { useCallback, useRef, useState, useTransition } from "react";

import { cn } from "@/lib/cn";
import { moneyMXN } from "@/lib/format";
import { Spinner } from "@/components/ui/primitives";
import { IconChevronLeft } from "@/components/ui/icons";
import {
  bookAppointment,
  prepareAppointmentPayment,
  rescheduleAppointment,
} from "@/server/actions/appointments";
import { resolverPago } from "@/lib/stripe-browser";
import type {
  BookingOptions,
  PaymentContext,
  RescheduleContext,
  ScheduleResult,
} from "@/server/queries/citas";
import { StepService } from "@/components/app/agendar/step-service";
import { StepSchedule } from "@/components/app/agendar/step-schedule";
import { StepPayment } from "@/components/app/agendar/step-payment";
import { BookingSuccess } from "@/components/app/agendar/booking-success";

/**
 * Asistente de 3 pasos para agendar y pagar (spec §7.3).
 * El CTA vive fijo abajo, por encima de la barra de navegación, y permanece
 * deshabilitado hasta que el paso está completo.
 */

type LoadSchedule = (input: {
  serviceId: string;
  professionalId: string;
  dateISO: string | null;
}) => Promise<ScheduleResult>;

type Confirmed = {
  title: string;
  serviceName: string;
  professionalName: string;
  startsAt: string;
  paymentLabel: string;
  message: string;
  total: number | null;
};

const STEP_TITLES = [
  "Elige el servicio",
  "Profesional y horario",
  "Confirma y paga",
];

export function BookingWizard({
  options,
  payment,
  loadSchedule,
  initialServiceId,
  reschedule,
  initialSchedule,
}: {
  options: BookingOptions;
  payment: PaymentContext;
  loadSchedule: LoadSchedule;
  initialServiceId: string | null;
  reschedule: RescheduleContext | null;
  /** Agenda precargada en el servidor cuando se entra a reagendar. */
  initialSchedule: ScheduleResult | null;
}) {
  const router = useRouter();

  const [step, setStep] = useState(reschedule ? 2 : 1);
  const [serviceId, setServiceId] = useState<string | null>(
    reschedule?.serviceId ?? initialServiceId,
  );
  const [professionalId, setProfessionalId] = useState<string | null>(
    reschedule?.professionalId ?? null,
  );
  const [schedule, setSchedule] = useState<ScheduleResult | null>(
    initialSchedule,
  );
  const [dateISO, setDateISO] = useState<string | null>(
    initialSchedule?.dateISO ?? null,
  );
  const [slotLabel, setSlotLabel] = useState<string | null>(null);
  const [slotStartsAt, setSlotStartsAt] = useState<string | null>(null);
  const [loading, startLoading] = useTransition();

  const [paymentMode, setPaymentMode] = useState<"ONLINE" | "AT_DESK">("ONLINE");
  const [cardId, setCardId] = useState<string | null>(
    payment.cards[0]?.id ?? null,
  );
  const [applyCredit, setApplyCredit] = useState(payment.creditTotal > 0);
  const [error, setError] = useState<string | null>(null);
  const [submitting, startSubmit] = useTransition();
  const [confirmed, setConfirmed] = useState<Confirmed | null>(null);

  const service = options.services.find((s) => s.id === serviceId) ?? null;
  const professionals = service
    ? options.professionals.filter((p) => p.specialty === service.specialty)
    : [];
  const professional =
    options.professionals.find((p) => p.id === professionalId) ?? null;
  const firstProfessionalId = professionals[0]?.id ?? null;

  const fetchSchedule = useCallback(
    (nextServiceId: string, nextProfessionalId: string, nextDate: string | null) => {
      // Al cambiar de fecha o de servicio se reinicia el horario (spec §7.3).
      setSlotLabel(null);
      setSlotStartsAt(null);
      startLoading(async () => {
        const result = await loadSchedule({
          serviceId: nextServiceId,
          professionalId: nextProfessionalId,
          dateISO: nextDate,
        });
        setSchedule(result);
        setDateISO(result.dateISO);
      });
    },
    [loadSchedule],
  );

  // Servicio + profesional cuya agenda ya está cargada, para no repedirla.
  const lastLoaded = useRef<string>(
    reschedule ? `${reschedule.serviceId}|${reschedule.professionalId}` : "",
  );

  /**
   * Al entrar al paso 2 preseleccionamos al primer profesional del servicio
   * para que los horarios aparezcan sin un toque extra.
   */
  const enterSchedule = () => {
    setStep(2);
    const pro = professionalId ?? firstProfessionalId;
    if (!serviceId || !pro) return;
    if (professionalId !== pro) setProfessionalId(pro);
    const key = `${serviceId}|${pro}`;
    if (lastLoaded.current === key) return;
    lastLoaded.current = key;
    fetchSchedule(serviceId, pro, null);
  };

  const onService = (id: string) => {
    if (id === serviceId) return;
    setServiceId(id);
    setProfessionalId(null);
    setSchedule(null);
    setDateISO(null);
    setSlotLabel(null);
    setSlotStartsAt(null);
    lastLoaded.current = "";
  };

  const onProfessional = (id: string) => {
    if (id === professionalId || !serviceId) return;
    setProfessionalId(id);
    lastLoaded.current = `${serviceId}|${id}`;
    fetchSchedule(serviceId, id, null);
  };

  const onDate = (nextDate: string) => {
    if (!serviceId || !professionalId) return;
    fetchSchedule(serviceId, professionalId, nextDate);
  };

  const credit = applyCredit && service
    ? Math.min(payment.creditTotal, service.priceMXN)
    : 0;
  const dueNow = service ? Math.max(0, service.priceMXN - credit) : 0;

  const canContinue =
    step === 1
      ? Boolean(serviceId)
      : step === 2
        ? Boolean(professionalId && slotStartsAt)
        : Boolean(reschedule) ||
          paymentMode === "AT_DESK" ||
          dueNow === 0 ||
          Boolean(cardId);

  const submit = () => {
    if (!service || !slotStartsAt) return;
    setError(null);

    startSubmit(async () => {
      if (reschedule) {
        const result = await rescheduleAppointment({
          appointmentId: reschedule.appointmentId,
          startsAt: slotStartsAt,
        });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        setConfirmed({
          title: "¡Cita reagendada!",
          serviceName: service.name,
          professionalName: professional
            ? `${professional.title} ${professional.name}`
            : "Por asignar",
          startsAt: slotStartsAt,
          paymentLabel: "Sin cambios",
          message:
            "Cambiamos tu horario y conservamos tu pago. Te enviamos la confirmación por correo.",
          total: null,
        });
        router.refresh();
        return;
      }

      /*
       * El pago en línea va en dos tiempos: primero se aparta el dinero —que
       * es cuando el banco puede pedir 3-D Secure, y eso solo se resuelve
       * aquí, en el navegador— y solo después se reserva el lugar y se cobra.
       */
      let paymentIntentId: string | undefined;
      if (paymentMode === "ONLINE" && dueNow > 0) {
        if (!cardId) {
          setError("Elige una tarjeta para pagar.");
          return;
        }
        const preparado = await prepareAppointmentPayment({
          serviceId: service.id,
          paymentMethodId: cardId,
          applyCredit: credit > 0,
        });
        const resuelto = await resolverPago(preparado, payment.gateway);
        if (!resuelto.ok) {
          setError(resuelto.error);
          return;
        }
        paymentIntentId = resuelto.paymentIntentId;
      }

      const token = payment.cards.find((c) => c.id === cardId)?.token;
      const result = await bookAppointment({
        serviceId: service.id,
        professionalId: professionalId!,
        startsAt: slotStartsAt,
        paymentMode,
        paymentMethodId: paymentMode === "ONLINE" ? token : undefined,
        paymentIntentId,
        applyCredit: credit > 0,
      });

      if (!result.ok) {
        // El error se muestra en el paso 3 sin perder lo capturado.
        setError(result.error);
        return;
      }

      setConfirmed({
        title: "¡Cita agendada!",
        serviceName: service.name,
        professionalName: professional
          ? `${professional.title} ${professional.name}`
          : "Por asignar",
        startsAt: slotStartsAt,
        paymentLabel:
          paymentMode === "ONLINE" ? "Pagada en línea" : "Pago en recepción",
        message:
          paymentMode === "ONLINE"
            ? "Tu cita quedó confirmada y te enviamos el comprobante por correo. Muestra tu QR de llegada al entrar a la clínica."
            : "Reservamos tu lugar. Paga en recepción al llegar; te pediremos confirmar tu asistencia 24 horas antes.",
        total: dueNow,
      });
      router.refresh();
    });
  };

  if (confirmed) {
    return <BookingSuccess {...confirmed} />;
  }

  const goBack = () => {
    setError(null);
    if (step === 1 || (reschedule && step === 2)) {
      router.push("/app/citas");
      return;
    }
    setStep((s) => s - 1);
  };

  const ctaLabel =
    step < 3
      ? "Continuar"
      : reschedule
        ? "Confirmar nuevo horario"
        : dueNow > 0 && paymentMode === "ONLINE"
          ? `Pagar ${moneyMXN(dueNow)}`
          : "Confirmar cita";

  return (
    <div className="pb-[112px] pt-4">
      <header className="px-5">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={goBack}
            aria-label="Volver al paso anterior"
            className="sv-tap sv-press -ml-2 flex items-center justify-center rounded-full text-navy"
          >
            <IconChevronLeft size={22} />
          </button>
          <div className="min-w-0 flex-1">
            <p className="sv-label text-muted">Paso {step} de 3</p>
            <h1 className="font-display text-[21px] font-bold leading-tight text-navy">
              {STEP_TITLES[step - 1]}
            </h1>
          </div>
        </div>

        <div
          className="mt-3 flex gap-1.5"
          role="progressbar"
          aria-valuemin={1}
          aria-valuemax={3}
          aria-valuenow={step}
          aria-label={`Paso ${step} de 3`}
        >
          {[1, 2, 3].map((n) => (
            <span
              key={n}
              className={cn(
                "h-1.5 flex-1 rounded-full transition-colors",
                n <= step ? "bg-navy" : "bg-bg-2",
              )}
            />
          ))}
        </div>
      </header>

      <div className="mt-5 px-5">
        {step === 1 && (
          <StepService
            services={options.services}
            value={serviceId}
            onChange={onService}
            locked={Boolean(reschedule)}
            lockedNote={
              reschedule
                ? `Estás reagendando tu cita de ${reschedule.serviceName}: el servicio no cambia.`
                : undefined
            }
          />
        )}

        {step === 2 && (
          <StepSchedule
            professionals={professionals}
            professionalId={professionalId}
            onProfessional={onProfessional}
            schedule={schedule}
            loading={loading}
            dateISO={dateISO}
            onDate={onDate}
            slotLabel={slotLabel}
            onSlot={(label, startsAt) => {
              setSlotLabel(label);
              setSlotStartsAt(startsAt);
            }}
            lockedProfessional={Boolean(reschedule)}
          />
        )}

        {step === 3 && service && slotStartsAt && (
          <StepPayment
            service={service}
            professional={professional}
            startsAt={slotStartsAt}
            payment={payment}
            paymentMode={paymentMode}
            onPaymentMode={setPaymentMode}
            cardId={cardId}
            onCard={setCardId}
            applyCredit={applyCredit}
            onApplyCredit={setApplyCredit}
            error={error}
            rescheduling={Boolean(reschedule)}
          />
        )}
      </div>

      <div className="fixed bottom-[84px] left-1/2 z-20 w-full max-w-[480px] -translate-x-1/2 border-t border-line bg-white/95 px-5 py-3 backdrop-blur">
        <button
          type="button"
          disabled={!canContinue || submitting}
          onClick={() => {
            if (step === 1) enterSchedule();
            else if (step === 2) setStep(3);
            else submit();
          }}
          className="sv-btn sv-btn-primary w-full"
        >
          {submitting && <Spinner size={16} />}
          {submitting
            ? reschedule
              ? "Guardando…"
              : "Procesando pago…"
            : ctaLabel}
        </button>
      </div>
    </div>
  );
}
