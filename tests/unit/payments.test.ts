import { beforeAll, describe, expect, it } from "vitest";

/**
 * La pasarela simulada y la conversión de unidades.
 *
 * Lo que se prueba aquí no es "que el mock funcione": es que el contrato que
 * comparte con Stripe se cumpla. Un cobro tiene que quedar **autorizado** y
 * no cobrado, el folio tiene que ser infalsificable, y los pesos tienen que
 * llegar a centavos sin perderse por el camino.
 */

beforeAll(() => {
  // Sin esto `createSignedToken` no tiene con qué firmar.
  process.env.APP_SECRET ??= "secreto-de-pruebas-para-pagos-0123456789";
  process.env.PAYMENT_PROVIDER = "mock";
});

const cargar = async () => await import("@/lib/payments");

describe("pesos y centavos", () => {
  it("convierte pesos enteros a centavos", async () => {
    const { aCentavos, aPesos } = await cargar();
    expect(aCentavos(650)).toBe(65_000);
    expect(aPesos(65_000)).toBe(650);
  });

  it("no pierde dinero en la ida y vuelta", async () => {
    const { aCentavos, aPesos } = await cargar();
    for (const pesos of [0, 1, 7, 550, 650, 1_100, 99_999]) {
      expect(aPesos(aCentavos(pesos))).toBe(pesos);
    }
  });
});

describe("pasarela simulada", () => {
  it("deja el cobro autorizado, no cobrado", async () => {
    const { paymentProvider } = await cargar();
    const intent = await paymentProvider().createIntent({
      amount: 650,
      description: "Consulta",
      customerRef: "cus_mock_pac-00482",
      methodRef: "pm_mock_visa_4821",
    });

    // Autorizado: el dinero está apartado y todavía se puede soltar.
    expect(intent.status).toBe("authorized");
  });

  it("solo queda cobrado después de capturarlo", async () => {
    const provider = (await cargar()).paymentProvider();
    const intent = await provider.createIntent({
      amount: 650,
      description: "Consulta",
      customerRef: null,
      methodRef: "pm_mock_visa_4821",
    });

    const cobrado = await provider.captureIntent(intent.intentId);
    expect(cobrado.status).toBe("succeeded");
    expect(cobrado.amount).toBe(650);
    expect(cobrado.providerRef).toMatch(/^ch_mock_/);
  });

  it("rechaza la tarjeta terminada en 0002, como Stripe en modo prueba", async () => {
    const { paymentProvider, LAST4_RECHAZADA } = await cargar();
    const intent = await paymentProvider().createIntent({
      amount: 550,
      description: "Consulta",
      customerRef: null,
      methodRef: `pm_mock_visa_${LAST4_RECHAZADA}`,
    });

    expect(intent.status).toBe("failed");
    expect(intent.error).toMatch(/rechazó la tarjeta/);
  });

  it("devuelve el importe y los datos que se le pasaron", async () => {
    const provider = (await cargar()).paymentProvider();
    const intent = await provider.createIntent({
      amount: 1_100,
      description: "Pedido",
      customerRef: null,
      methodRef: "pm_mock_visa_4821",
      metadata: { patientId: "pac_1", concepto: "farmacia" },
    });

    const consultado = await provider.retrieveIntent(intent.intentId);
    expect(consultado.amount).toBe(1_100);
    expect(consultado.metadata.patientId).toBe("pac_1");
  });

  it("da el mismo cargo cada vez que se consulta el mismo cobro", async () => {
    const provider = (await cargar()).paymentProvider();
    const intent = await provider.createIntent({
      amount: 650,
      description: "Consulta",
      customerRef: null,
      methodRef: "pm_mock_visa_4821",
    });

    const uno = await provider.captureIntent(intent.intentId);
    const dos = await provider.captureIntent(intent.intentId);
    // Si cambiara, un reembolso apuntaría a un cargo que no existe.
    expect(uno.providerRef).toBe(dos.providerRef);
  });

  it("no acepta un folio inventado", async () => {
    const provider = (await cargar()).paymentProvider();
    const falso = await provider.retrieveIntent("pi_mock_yo.lo.invente");
    expect(falso.status).toBe("failed");
    expect(falso.amount).toBe(0);
  });

  it("no acepta un folio al que le cambiaron el importe", async () => {
    const provider = (await cargar()).paymentProvider();
    const intent = await provider.createIntent({
      amount: 100,
      description: "Consulta",
      customerRef: null,
      methodRef: "pm_mock_visa_4821",
    });

    // Se reescribe el cuerpo con un importe mayor, conservando la firma.
    const [, exp, firma] = intent.intentId
      .slice("pi_mock_".length)
      .split(".");
    const alterado = Buffer.from(
      JSON.stringify({ ok: true, amount: 100_000, metadata: {} }),
    ).toString("base64url");

    const manipulado = await provider.retrieveIntent(
      `pi_mock_${alterado}.${exp}.${firma}`,
    );
    expect(manipulado.status).toBe("failed");
  });

  it("el alta de tarjeta pide una pasarela de verdad", async () => {
    const provider = (await cargar()).paymentProvider();
    const resultado = await provider.confirmCardSetup("seti_mock_1");
    expect(resultado.ok).toBe(false);
  });
});
