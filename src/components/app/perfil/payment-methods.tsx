"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Badge, Card, CardTitle, EmptyState } from "@/components/ui/primitives";
import { Checkbox, Field, SubmitButton } from "@/components/ui/controls";
import { BottomSheet, ConfirmSheet } from "@/components/ui/sheet";
import {
  IconCreditCard,
  IconLock,
  IconPlus,
  IconTrash,
} from "@/components/ui/icons";
import { useToast } from "@/components/ui/toast";
import {
  addPaymentMethod,
  removePaymentMethod,
  setDefaultPaymentMethod,
} from "@/server/actions/profile";
import type { ProfileData } from "@/server/queries/salud";
import type { GatewayConfig } from "@/lib/stripe-browser";
import { StripeCardForm } from "@/components/app/perfil/stripe-card-form";

type Method = ProfileData["paymentMethods"][number];

/**
 * Métodos de pago guardados (spec §7.12).
 * El número completo nunca sale del formulario: el servidor solo conserva
 * marca y últimos 4 (spec §13).
 */
export function PaymentMethods({
  methods,
  gateway,
}: {
  methods: Method[];
  gateway: GatewayConfig;
}) {
  const router = useRouter();
  const toast = useToast();
  const [pending, startTransition] = useTransition();

  const [addOpen, setAddOpen] = useState(false);
  const [toRemove, setToRemove] = useState<Method | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [card, setCard] = useState({
    number: "",
    expMonth: "",
    expYear: "",
    makeDefault: false,
  });

  const resetCard = () =>
    setCard({ number: "", expMonth: "", expYear: "", makeDefault: false });

  const onAdd = (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    startTransition(async () => {
      const result = await addPaymentMethod({
        number: card.number,
        expMonth: card.expMonth,
        expYear: card.expYear,
        makeDefault: card.makeDefault,
      });
      if (result.ok) {
        setAddOpen(false);
        resetCard();
        toast.success(result.message);
        router.refresh();
      } else {
        setError(result.error);
      }
    });
  };

  const onRemove = () => {
    if (!toRemove) return;
    const id = toRemove.id;
    startTransition(async () => {
      const result = await removePaymentMethod(id);
      if (result.ok) {
        setToRemove(null);
        toast.success(result.message);
        router.refresh();
      } else {
        toast.error(result.error);
      }
    });
  };

  const onMakeDefault = (id: string) => {
    startTransition(async () => {
      const result = await setDefaultPaymentMethod(id);
      if (result.ok) {
        toast.success(result.message);
        router.refresh();
      } else {
        toast.error(result.error);
      }
    });
  };

  return (
    <Card className="p-4">
      <CardTitle
        action={
          <button
            type="button"
            onClick={() => {
              setError(null);
              setAddOpen(true);
            }}
            className="sv-btn sv-btn-secondary h-10 min-h-10 px-3 text-[12.5px]"
          >
            <IconPlus size={15} />
            Agregar
          </button>
        }
      >
        Métodos de pago
      </CardTitle>

      {methods.length === 0 ? (
        <EmptyState
          icon={<IconCreditCard size={22} />}
          title="No tienes tarjetas guardadas"
          description="Guarda una tarjeta para pagar tus citas en línea más rápido."
        />
      ) : (
        <ul className="mt-3 space-y-2.5">
          {methods.map((method) => (
            <li
              key={method.id}
              className="flex items-center gap-3 rounded-[14px] border border-line p-3"
            >
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] bg-ice text-blue">
                <IconCreditCard size={19} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <p className="truncate text-[14px] font-semibold text-navy">
                    {method.brand} •••• {method.last4}
                  </p>
                  {method.isDefault && (
                    <Badge tone="blue">Predeterminada</Badge>
                  )}
                </div>
                <p className="text-[12px] text-muted">
                  Vence {method.expLabel}
                </p>
                {!method.isDefault && (
                  <button
                    type="button"
                    onClick={() => onMakeDefault(method.id)}
                    disabled={pending}
                    className="mt-1 text-[12px] font-semibold text-blue underline underline-offset-2"
                  >
                    Usar como predeterminada
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setToRemove(method)}
                aria-label={`Quitar la tarjeta ${method.brand} terminada en ${method.last4}`}
                className="sv-tap sv-press flex shrink-0 items-center justify-center rounded-full border border-red-line text-red"
              >
                <IconTrash size={18} />
              </button>
            </li>
          ))}
        </ul>
      )}

      <p className="mt-3 flex items-start gap-1.5 text-[11.5px] leading-relaxed text-muted">
        <IconLock size={13} className="mt-px shrink-0" />
        Nunca guardamos el número completo ni el código de seguridad: solo la
        marca y los últimos cuatro dígitos.
      </p>

      <BottomSheet
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Agregar tarjeta"
        subtitle="Tarjeta de prueba: 4242 4242 4242 4242"
      >
        {/*
         * Con pasarela real el número se escribe en el formulario de Stripe,
         * que vive en un marco aparte: ni esta página ni el servidor lo ven.
         * El formulario de abajo solo existe para la pasarela simulada, que
         * es la que corre en local y en las pruebas.
         */}
        {gateway.provider === "stripe" ? (
          <StripeCardForm
            gateway={gateway}
            onDone={(message) => {
              setAddOpen(false);
              toast.success(message);
              router.refresh();
            }}
          />
        ) : (
          <form className="space-y-3 pb-2" onSubmit={onAdd} noValidate>
            <Field label="Número de tarjeta" required>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="cc-number"
                required
                maxLength={23}
                placeholder="0000 0000 0000 0000"
                value={card.number}
                onChange={(event) =>
                  setCard((c) => ({ ...c, number: event.target.value }))
                }
                className="sv-input tabular-nums"
              />
            </Field>

            <div className="grid grid-cols-2 gap-3">
              <Field label="Mes de vencimiento" required>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="cc-exp-month"
                  required
                  maxLength={2}
                  placeholder="08"
                  value={card.expMonth}
                  onChange={(event) =>
                    setCard((c) => ({ ...c, expMonth: event.target.value }))
                  }
                  className="sv-input tabular-nums"
                />
              </Field>
              <Field label="Año de vencimiento" required>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="cc-exp-year"
                  required
                  maxLength={4}
                  placeholder="2028"
                  value={card.expYear}
                  onChange={(event) =>
                    setCard((c) => ({ ...c, expYear: event.target.value }))
                  }
                  className="sv-input tabular-nums"
                />
              </Field>
            </div>

            <Checkbox
              checked={card.makeDefault}
              onChange={(checked) =>
                setCard((c) => ({ ...c, makeDefault: checked }))
              }
              label="Usarla como predeterminada"
            />

            {error && (
              <p role="alert" className="text-[12.5px] font-semibold text-red">
                {error}
              </p>
            )}

            <SubmitButton
              pending={pending}
              pendingLabel="Guardando…"
              className="w-full"
            >
              Guardar tarjeta
            </SubmitButton>
          </form>
        )}
      </BottomSheet>

      <ConfirmSheet
        open={toRemove !== null}
        onClose={() => setToRemove(null)}
        title="¿Quitar esta tarjeta?"
        body={
          toRemove
            ? `Quitaremos la tarjeta ${toRemove.brand} •••• ${toRemove.last4}. Podrás volver a guardarla cuando quieras.`
            : ""
        }
        confirmLabel="Sí, quitar la tarjeta"
        cancelLabel="Conservarla"
        onConfirm={onRemove}
        pending={pending}
      />
    </Card>
  );
}
