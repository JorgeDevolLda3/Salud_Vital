"use client";

import { useEffect, useState } from "react";
import {
  Elements,
  PaymentElement,
  useElements,
  useStripe,
} from "@stripe/react-stripe-js";

import { Checkbox, SubmitButton } from "@/components/ui/controls";
import { Notice, Spinner } from "@/components/ui/primitives";
import { stripeBrowser, type GatewayConfig } from "@/lib/stripe-browser";
import { finishCardSetup, startCardSetup } from "@/server/actions/profile";

/**
 * Alta de tarjeta con el formulario de la pasarela (spec §13).
 *
 * El número de la tarjeta se escribe dentro de un marco que sirve Stripe, no
 * nuestra página: ni este componente ni el servidor llegan a verlo. Lo que
 * vuelve es una referencia, y con ella se guardan marca y últimos cuatro.
 */

function Formulario({
  setupId,
  onDone,
}: {
  setupId: string;
  onDone: (message: string) => void;
}) {
  const stripe = useStripe();
  const elements = useElements();
  const [makeDefault, setMakeDefault] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!stripe || !elements) return;

    setError(null);
    setWorking(true);
    try {
      /*
       * `redirect: "if_required"` deja la autenticación del banco dentro de
       * la misma pantalla cuando se puede. Solo los métodos que obligan a
       * salir del sitio usarían `return_url`, y aquí solo se guardan
       * tarjetas.
       */
      const { error: fallo } = await stripe.confirmSetup({
        elements,
        redirect: "if_required",
      });

      if (fallo) {
        setError(fallo.message ?? "No pudimos guardar la tarjeta.");
        return;
      }

      // El servidor no se fía del navegador: vuelve a preguntarle a Stripe.
      const guardada = await finishCardSetup(setupId, makeDefault);
      if (!guardada.ok) {
        setError(guardada.error);
        return;
      }
      onDone(guardada.message);
    } finally {
      setWorking(false);
    }
  };

  return (
    <form className="space-y-3 pb-2" onSubmit={onSubmit} noValidate>
      <PaymentElement options={{ layout: "tabs" }} />

      <Checkbox
        checked={makeDefault}
        onChange={setMakeDefault}
        label="Usarla como predeterminada"
      />

      {error && <Notice tone="danger">{error}</Notice>}

      <SubmitButton pending={working} disabled={!stripe}>
        Guardar tarjeta
      </SubmitButton>
    </form>
  );
}

export function StripeCardForm({
  gateway,
  onDone,
}: {
  gateway: GatewayConfig;
  onDone: (message: string) => void;
}) {
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [setupId, setSetupId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let vigente = true;
    void startCardSetup().then((resultado) => {
      if (!vigente) return;
      if (resultado.ok) {
        setClientSecret(resultado.clientSecret);
        setSetupId(resultado.setupId);
      } else {
        setError(resultado.error);
      }
    });
    return () => {
      vigente = false;
    };
  }, []);

  if (error) return <Notice tone="danger">{error}</Notice>;

  if (!clientSecret || !setupId || !gateway.publishableKey) {
    return (
      <div className="flex justify-center py-8">
        <Spinner />
      </div>
    );
  }

  return (
    <Elements
      stripe={stripeBrowser(gateway.publishableKey)}
      options={{ clientSecret, locale: "es" }}
    >
      <Formulario setupId={setupId} onDone={onDone} />
    </Elements>
  );
}
