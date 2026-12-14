/** Resultado uniforme de las server actions. */
export type ActionResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; error: string };

export function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

/**
 * Lo que devuelve un paso "aparta el dinero" antes de reservar o de pedir.
 *
 * `requires_action` es el caso que obliga a partir el cobro en dos: el banco
 * pide 3-D Secure y eso solo se resuelve en el navegador del paciente.
 */
export type PreparedPayment =
  | { ok: true; status: "authorized"; paymentIntentId: string }
  | {
      ok: true;
      status: "requires_action";
      paymentIntentId: string;
      clientSecret: string;
    }
  | { ok: false; error: string };
