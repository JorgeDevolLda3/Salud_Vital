"use client";

import { useRef, useState, useTransition } from "react";

import { money } from "@/lib/format";
import type { Fulfillment } from "@/lib/enums";
import { Badge, Notice } from "@/components/ui/primitives";
import { BottomSheet } from "@/components/ui/sheet";
import {
  Checkbox,
  Field,
  RadioCard,
  Stepper,
  SubmitButton,
} from "@/components/ui/controls";
import {
  IconAlert,
  IconCheck,
  IconFile,
  IconQr,
  IconShield,
} from "@/components/ui/icons";
import {
  placeOrder,
  prepareOrderPayment,
  setCartQty,
} from "@/server/actions/farmacia";
import { resolverPago } from "@/lib/stripe-browser";
import type {
  CartLineDTO,
  PharmacyHome,
  SavedCardDTO,
} from "@/server/queries/farmacia";

type Placed = { folio: string; fulfillment: Fulfillment; window: string | null };

/**
 * Hoja del pedido (spec §7.9 y §6.4): líneas, forma de entrega, detalle de
 * entrega, total y "Confirmar y pagar".
 *
 * La receta se pide aquí cuando alguna línea la exige, pero quien de verdad
 * la exige es el servidor: `placeOrder` rechaza el pago si no llega una
 * receta vigente del propio paciente.
 */
export function OrderSheet({
  open,
  onClose,
  cart,
  data,
  onCart,
  onPlaced,
}: {
  open: boolean;
  onClose: () => void;
  cart: CartLineDTO[];
  data: PharmacyHome;
  onCart: (cart: CartLineDTO[]) => void;
  onPlaced: () => void;
}) {
  const [fulfillment, setFulfillment] = useState<Fulfillment>("PICKUP");
  const [address, setAddress] = useState(data.address ?? "");
  const [editingAddress, setEditingAddress] = useState(false);
  const [slot, setSlot] = useState(data.deliveryWindows[0] ?? "");
  const [cardId, setCardId] = useState<string | null>(data.cards[0]?.id ?? null);
  const [prescriptionId, setPrescriptionId] = useState<string | null>(
    data.prefillPrescriptionId ?? data.prescriptions[0]?.id ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const [placed, setPlaced] = useState<Placed | null>(null);
  const [pending, startTransition] = useTransition();

  const subtotal = cart.reduce((sum, line) => sum + line.unitPrice * line.qty, 0);
  const shipping = fulfillment === "HOME" ? data.homeDeliveryFee : 0;
  const total = subtotal + shipping;
  const needsPrescription = cart.some((line) => line.requiresPrescription);

  /**
   * Igual que en el catálogo: el número se mueve en el mismo gesto, porque el
   * `Stepper` parte del que tiene pintado para calcular el siguiente, y cada
   * cambio toma un turno para que una respuesta lenta no pise a la siguiente.
   */
  const turno = useRef(0);

  const changeQty = (line: CartLineDTO, qty: number) => {
    const mio = ++turno.current;
    const previo = cart;
    onCart(
      qty === 0
        ? cart.filter((item) => item.id !== line.id)
        : cart.map((item) => (item.id === line.id ? { ...item, qty } : item)),
    );
    startTransition(async () => {
      const result = await setCartQty({ cartItemId: line.id, qty });
      if (mio !== turno.current) return;
      if (result.ok) {
        onCart(result.cart);
      } else {
        setError(result.error);
        onCart(previo);
      }
    });
  };

  const confirm = () =>
    startTransition(async () => {
      setError(null);
      /*
       * Igual que al agendar: primero se aparta el dinero —paso en el que el
       * banco puede pedir 3-D Secure, que solo se resuelve en el navegador— y
       * después se crea el pedido y se cobra.
       */
      if (!cardId) {
        setError("Elige una tarjeta para pagar.");
        return;
      }
      const preparado = await prepareOrderPayment({
        fulfillment,
        paymentMethodId: cardId,
      });
      const resuelto = await resolverPago(preparado, data.gateway);
      if (!resuelto.ok) {
        setError(resuelto.error);
        return;
      }

      const result = await placeOrder({
        fulfillment,
        address: fulfillment === "HOME" ? address : undefined,
        deliveryWindow: fulfillment === "HOME" ? slot : undefined,
        paymentMethodId: cardId,
        paymentIntentId: resuelto.paymentIntentId,
        prescriptionDocId: needsPrescription ? prescriptionId : null,
      });
      if (result.ok) {
        setPlaced({
          folio: result.folio,
          fulfillment: result.fulfillment,
          window: fulfillment === "HOME" ? slot : null,
        });
        onPlaced();
      } else {
        setError(result.error);
      }
    });

  // ------------------------------------------------- Éxito (spec §7.9)
  if (placed) {
    return (
      <BottomSheet open={open} onClose={onClose}>
        <div className="space-y-4 py-4 text-center">
          <span className="mx-auto flex h-16 w-16 animate-[var(--animate-pop)] items-center justify-center rounded-full bg-green-bg text-green">
            <IconCheck size={32} strokeWidth={2.4} />
          </span>
          <div>
            <h2 className="font-display text-[20px] font-bold text-navy">
              ¡Pedido confirmado!
            </h2>
            <p className="mt-1 text-[13.5px] leading-relaxed text-ink-2">
              {placed.fulfillment === "PICKUP"
                ? "Lo preparamos en aproximadamente una hora. Te avisamos cuando esté listo y lo recoges en el mostrador de farmacia mostrando tu código QR."
                : `Sale a tu domicilio en la ventana ${placed.window}. Te avisamos cuando vaya en camino.`}
            </p>
            <p className="mt-2 text-[12.5px] text-muted">
              Folio <span className="font-bold text-navy">{placed.folio}</span> ·
              lo sigues desde «Mis pedidos».
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="sv-btn sv-btn-primary w-full"
          >
            Entendido
          </button>
        </div>
      </BottomSheet>
    );
  }

  // --------------------------------------------------------- El pedido
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Tu pedido"
      subtitle={cart.length === 1 ? "1 producto" : `${cart.length} productos`}
      footer={
        <div className="space-y-2">
          <div className="flex items-baseline justify-between gap-3 pb-1">
            <span className="text-[13px] text-muted">Total</span>
            <span className="font-display text-[20px] font-bold tabular-nums text-navy">
              {money(total)}
            </span>
          </div>
          <SubmitButton
            type="button"
            onClick={confirm}
            pending={pending}
            pendingLabel="Procesando pago…"
            disabled={cart.length === 0 || !cardId}
            className="w-full"
          >
            Confirmar y pagar
          </SubmitButton>
          <button
            type="button"
            onClick={onClose}
            className="sv-btn sv-btn-secondary w-full"
          >
            Seguir comprando
          </button>
        </div>
      }
    >
      <div className="space-y-4 pb-2">
        {error && (
          <Notice tone="danger" icon={<IconAlert size={16} />}>
            <span role="alert">{error}</span>
          </Notice>
        )}

        <ul role="list" aria-label="Líneas del pedido" className="space-y-2.5">
          {cart.map((line) => (
            <li
              key={line.id}
              className="flex items-center gap-3 border-b border-line pb-2.5 last:border-0"
            >
              <div className="min-w-0 flex-1">
                <p className="text-[13.5px] font-semibold leading-tight text-navy">
                  {line.name}
                </p>
                <p className="mt-0.5 text-[11.5px] text-muted">
                  {line.presentation} · {money(line.unitPrice)} c/u
                </p>
                {line.requiresPrescription && (
                  <Badge tone="orange" className="mt-1">
                    Requiere receta
                  </Badge>
                )}
              </div>
              <Stepper
                value={line.qty}
                onChange={(qty) => changeQty(line, qty)}
                max={line.stock === null ? 20 : Math.min(20, line.stock)}
                ariaLabel={`Cantidad de ${line.name}`}
              />
              <span className="w-16 shrink-0 text-right text-[13.5px] font-bold tabular-nums text-navy">
                {money(line.unitPrice * line.qty)}
              </span>
            </li>
          ))}
        </ul>

        {needsPrescription && (
          <fieldset className="space-y-2.5 rounded-[14px] bg-orange-bg p-3.5">
            <legend className="sr-only">Receta para los medicamentos que la exigen</legend>
            <p className="flex items-center gap-1.5 text-[12.5px] font-bold text-orange-dark">
              <IconFile size={15} />
              Tu pedido incluye medicamentos con receta
            </p>
            {data.prescriptions.length === 0 ? (
              <p className="text-[12.5px] text-orange-dark">
                No tienes recetas vigentes. Quita esos productos o pide una
                receta a tu médico para poder surtirlos.
              </p>
            ) : (
              data.prescriptions.map((prescription) => (
                <Checkbox
                  key={prescription.id}
                  size={22}
                  checked={prescriptionId === prescription.id}
                  onChange={(checked) =>
                    setPrescriptionId(checked ? prescription.id : null)
                  }
                  label={prescription.attachLabel}
                  labelClassName="text-[13px]"
                />
              ))
            )}
          </fieldset>
        )}

        <fieldset className="space-y-2.5">
          <legend className="sv-label mb-2 text-muted">Forma de entrega</legend>

          <RadioCard
            name="forma-de-entrega"
            checked={fulfillment === "PICKUP"}
            onChange={() => setFulfillment("PICKUP")}
            title="Pick-up en clínica"
            subtitle="Gratis · listo en aproximadamente 1 hora"
          >
            <p className="flex items-start gap-2 text-[12.5px] leading-relaxed text-ink-2">
              <IconQr size={16} className="mt-px shrink-0" />
              Recógelo en el mostrador de farmacia mostrando el código QR de tu
              pedido. Te avisamos en cuanto esté listo.
            </p>
          </RadioCard>

          <RadioCard
            name="forma-de-entrega"
            checked={fulfillment === "HOME"}
            onChange={() => setFulfillment("HOME")}
            title="Envío a domicilio"
            subtitle={`${money(data.homeDeliveryFee)} · eliges la ventana horaria`}
          >
            <div className="space-y-3">
              {editingAddress || !data.address ? (
                <Field label="Dirección de entrega">
                  <input
                    value={address}
                    onChange={(event) => setAddress(event.target.value)}
                    maxLength={160}
                    autoComplete="street-address"
                    className="sv-input"
                    placeholder="Calle, número y colonia"
                  />
                </Field>
              ) : (
                <div className="flex items-start justify-between gap-3">
                  <p className="min-w-0 text-[12.5px] text-ink-2">{address}</p>
                  <button
                    type="button"
                    onClick={() => setEditingAddress(true)}
                    className="shrink-0 text-[12.5px] font-semibold text-blue underline underline-offset-2"
                  >
                    Cambiar
                  </button>
                </div>
              )}

              <div
                role="radiogroup"
                aria-label="Ventana de entrega"
                className="space-y-1.5"
              >
                {data.deliveryWindows.map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={option === slot}
                    onClick={() => setSlot(option)}
                    className={`sv-press flex min-h-11 w-full items-center gap-2.5 rounded-[12px] border px-3 text-left text-[13px] font-semibold ${
                      option === slot
                        ? "border-blue bg-white text-navy"
                        : "border-line-2 bg-white text-ink-2"
                    }`}
                  >
                    <span
                      className={`h-3.5 w-3.5 shrink-0 rounded-full border-2 ${
                        option === slot ? "border-blue bg-blue" : "border-line-2"
                      }`}
                      aria-hidden="true"
                    />
                    {option}
                  </button>
                ))}
              </div>
            </div>
          </RadioCard>
        </fieldset>

        <div className="space-y-2 rounded-[14px] bg-bg-2 p-3.5">
          <Row label="Productos" value={money(subtotal)} />
          <Row
            label="Entrega"
            value={shipping === 0 ? "Gratis" : money(shipping)}
          />
          <Row label="Total" value={money(total)} strong />
        </div>

        <fieldset className="space-y-2.5">
          <legend className="sv-label mb-2 text-muted">Forma de pago</legend>
          {data.cards.length === 0 ? (
            <Notice tone="warn">
              No tienes tarjetas guardadas. Agrega una desde tu perfil para
              pagar tu pedido.
            </Notice>
          ) : (
            <>
              <div role="radiogroup" aria-label="Tarjeta guardada" className="space-y-2">
                {data.cards.map((card: SavedCardDTO) => (
                  <button
                    key={card.id}
                    type="button"
                    role="radio"
                    aria-checked={card.id === cardId}
                    onClick={() => setCardId(card.id)}
                    className={`sv-press flex min-h-11 w-full items-center gap-2.5 rounded-[12px] border px-3 py-2 text-left text-[13px] font-semibold ${
                      card.id === cardId
                        ? "border-blue bg-white text-navy"
                        : "border-line-2 bg-white text-ink-2"
                    }`}
                  >
                    <span
                      className={`h-3.5 w-3.5 shrink-0 rounded-full border-2 ${
                        card.id === cardId ? "border-blue bg-blue" : "border-line-2"
                      }`}
                      aria-hidden="true"
                    />
                    {card.label}
                  </button>
                ))}
              </div>

              <p className="flex items-center gap-1.5 text-[12px] text-muted">
                <IconShield size={14} />
                Pago cifrado mediante pasarela segura. Tu banco puede pedirte
                que confirmes el cargo.
              </p>
            </>
          )}
        </fieldset>
      </div>
    </BottomSheet>
  );
}

function Row({
  label,
  value,
  strong,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className={strong ? "text-[13px] font-semibold text-navy" : "text-[12.5px] text-muted"}>
        {label}
      </span>
      <span
        className={
          strong
            ? "font-display text-[17px] font-bold tabular-nums text-navy"
            : "text-[13px] font-semibold tabular-nums text-navy"
        }
      >
        {value}
      </span>
    </div>
  );
}
