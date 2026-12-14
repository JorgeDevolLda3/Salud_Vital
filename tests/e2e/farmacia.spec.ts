import { expect, test, type Page } from "@playwright/test";
import {
  clicConEfecto,
  CUENTAS,
  esperarToast,
  iniciarSesion,
  resembrar,
} from "./apoyo";

/**
 * Farmacia (spec §7.9 paciente y §9.6 panel), incluido el criterio de
 * aceptación §17.6 de punta a punta.
 */

/**
 * Las tarjetas son `listitem`, igual que el menú lateral y la barra inferior,
 * así que cada lista se busca por su nombre accesible.
 *
 * Y se toman solo los hijos directos: dentro de cada pedido vive la lista de
 * sus líneas, que también es una lista.
 */
const items = (page: Page, lista: string) =>
  page.getByRole("list", { name: lista }).locator("> li");

const catalogo = (page: Page) => items(page, "Catálogo de farmacia");
const misPedidos = (page: Page) => items(page, "Mis pedidos de farmacia");

/** Tarjeta de un producto del catálogo, por su nombre. */
const producto = (page: Page, nombre: string) =>
  catalogo(page).filter({ hasText: nombre });

/** Pedido en una columna del mostrador. */
const enColumna = (page: Page, columna: string, folio: string) =>
  items(page, `Pedidos: ${columna}`).filter({ hasText: folio });

test.describe("catálogo y carrito del paciente", () => {
  test.beforeAll(resembrar);

  test.beforeEach(async ({ page }) => {
    await iniciarSesion(page, CUENTAS.paciente, /\/app$/);
    await page.goto("/app/farmacia");
  });

  test("el catálogo se filtra por categoría y por búsqueda", async ({ page }) => {
    await expect(catalogo(page)).toHaveCount(6);

    await clicConEfecto(
      () => page.getByRole("button", { name: /^Digestivo/ }).click(),
      () => expect(catalogo(page)).toHaveCount(2, { timeout: 4_000 }),
    );
    await expect(producto(page, "Omeprazol")).toBeVisible();
    await expect(producto(page, "Naproxeno")).toHaveCount(0);

    await page.getByRole("button", { name: /^Todos/ }).click();
    await page.getByLabel("Buscar medicamento o sustancia").fill("suero");
    await expect(catalogo(page)).toHaveCount(1);
    await expect(producto(page, "Suero oral")).toBeVisible();

    // Lo que no está en el catálogo lleva directo a la solicitud especial.
    await page.getByLabel("Buscar medicamento o sustancia").fill("clonazepam");
    await expect(page.getByText("No encontramos ese medicamento")).toBeVisible();
  });

  test("el + se convierte en contador y la barra del carrito suma", async ({
    page,
  }) => {
    const paracetamol = producto(page, "Paracetamol");

    await clicConEfecto(
      () =>
        paracetamol
          .getByRole("button", { name: "Agregar Paracetamol al carrito" })
          .click(),
      () =>
        expect(
          paracetamol.getByRole("group", { name: "Cantidad de Paracetamol" }),
        ).toBeVisible({ timeout: 5_000 }),
    );

    const barra = page.getByRole("button", { name: /Ver pedido/ });
    await expect(barra).toContainText("$35");
    await expect(barra).toContainText("1 producto");

    // El contador del catálogo y el de la barra son el mismo número.
    await paracetamol.getByRole("button", { name: "Agregar uno" }).click();
    await expect(barra).toContainText("$70");
    await expect(barra).toContainText("2 productos");

    // Bajar a cero quita la línea y la barra desaparece.
    await paracetamol.getByRole("button", { name: "Quitar uno" }).click();
    await paracetamol.getByRole("button", { name: "Quitar uno" }).click();
    await expect(page.getByRole("button", { name: /Ver pedido/ })).toHaveCount(0);
  });

  test("un producto sin existencia abre la solicitud especial precargada", async ({
    page,
  }) => {
    await clicConEfecto(
      () =>
        producto(page, "Pregabalina")
          .getByRole("button", { name: "Sin stock · Solicitar" })
          .click(),
      () =>
        expect(page.getByRole("dialog")).toContainText("Solicitud especial", {
          timeout: 5_000,
        }),
    );

    await expect(
      page.getByLabel("Medicamento y presentación"),
    ).toHaveValue("Pregabalina · 75 mg · 28 cápsulas");

    // La receta vigente de Mariana se ofrece, pero no viene marcada.
    const receta = page.getByRole("checkbox", { name: /Adjuntar receta de/ });
    await expect(receta).toHaveAttribute("aria-checked", "false");
  });

  // Al final del bloque: deja la cotización sembrada en "Rechazada" y las
  // pruebas anteriores la necesitan viva.
  test("la cotización pendiente se puede rechazar", async ({ page }) => {
    await expect(page.getByText("Farmacia te cotizó")).toBeVisible();
    await expect(page.getByText("Pregabalina 75 mg · 28 cápsulas")).toBeVisible();

    await clicConEfecto(
      () => page.getByRole("button", { name: "Rechazar" }).click(),
      () => esperarToast(page, "Cotización rechazada"),
    );

    await expect(page.getByText("Farmacia te cotizó")).toHaveCount(0, {
      timeout: 10_000,
    });
    await expect(page.getByText("¿No está en el catálogo?")).toBeVisible();
  });
});

test.describe("pago del pedido", () => {
  test.beforeAll(resembrar);

  test("sin receta vigente adjunta, el servidor no deja pagar", async ({
    page,
  }) => {
    await iniciarSesion(page, CUENTAS.paciente, /\/app$/);
    await page.goto("/app/farmacia");

    // Naproxeno es el que lleva la marca "Requiere receta" (spec §6.4).
    await clicConEfecto(
      () =>
        producto(page, "Naproxeno")
          .getByRole("button", { name: "Agregar Naproxeno al carrito" })
          .click(),
      () =>
        expect(page.getByRole("button", { name: /Ver pedido/ })).toBeVisible({
          timeout: 5_000,
        }),
    );

    await page.getByRole("button", { name: /Ver pedido/ }).click();
    const pedido = page.getByRole("dialog");
    await expect(pedido).toContainText("Tu pedido incluye medicamentos con receta");

    // Se desmarca la receta a propósito: la UI deja intentarlo y es el
    // servidor quien lo rechaza.
    await pedido.getByRole("checkbox", { name: /Adjuntar receta de/ }).click();
    await pedido.getByRole("button", { name: "Confirmar y pagar" }).click();

    await expect(pedido.getByRole("alert")).toContainText(
      "Adjunta una receta vigente",
    );

    // Con la receta marcada sí se cobra.
    await pedido.getByRole("checkbox", { name: /Adjuntar receta de/ }).click();
    await pedido.getByRole("button", { name: "Confirmar y pagar" }).click();

    await expect(pedido.getByText("¡Pedido confirmado!")).toBeVisible({
      timeout: 15_000,
    });
    await expect(pedido).toContainText("mostrador de farmacia");

    await pedido.getByRole("button", { name: "Entendido" }).click();
    await expect(misPedidos(page).first()).toContainText("Naproxeno", {
      timeout: 10_000,
    });
  });

  test("el envío a domicilio cobra el costo de entrega", async ({ page }) => {
    await iniciarSesion(page, CUENTAS.paciente, /\/app$/);
    await page.goto("/app/farmacia");

    await clicConEfecto(
      () =>
        producto(page, "Suero oral")
          .getByRole("button", { name: "Agregar Suero oral al carrito" })
          .click(),
      () =>
        expect(page.getByRole("button", { name: /Ver pedido/ })).toBeVisible({
          timeout: 5_000,
        }),
    );

    await page.getByRole("button", { name: /Ver pedido/ }).click();
    const pedido = page.getByRole("dialog");

    // Con pick-up la entrega es gratis; al cambiar a domicilio suma $49.
    // El `input` del radio va oculto para lectores de pantalla; lo que se
    // pulsa es la tarjeta, igual que haría una persona.
    await pedido.getByText("Envío a domicilio", { exact: true }).click();
    await expect(pedido).toContainText("Av. Constitución 1450");
    await expect(pedido).toContainText("$49");
    await expect(pedido.getByText("$81").first()).toBeVisible();

    await pedido.getByRole("button", { name: "Confirmar y pagar" }).click();

    await expect(pedido.getByText("¡Pedido confirmado!")).toBeVisible({
      timeout: 15_000,
    });
    await expect(pedido).toContainText("Sale a tu domicilio");
  });
});

/**
 * §17.6 completo: Mariana pide un medicamento sin existencia con su receta
 * adjunta, farmacia cotiza, ella acepta, se agrega al carrito, paga con
 * pick-up y el pedido avanza hasta "Listo para recoger" y se entrega con el
 * folio del QR.
 */
test.describe("solicitud especial de punta a punta", () => {
  test.beforeAll(resembrar);

  test("de la solicitud con receta a la entrega en el mostrador", async ({
    page,
  }) => {
    // ------------------------------------- Mariana envía la solicitud
    await iniciarSesion(page, CUENTAS.paciente, /\/app$/);
    await page.goto("/app/farmacia");

    // La cotización sembrada estorba a la nueva: primero se despacha.
    await clicConEfecto(
      () => page.getByRole("button", { name: "Rechazar" }).click(),
      () => esperarToast(page, "Cotización rechazada"),
    );
    await expect(page.getByText("¿No está en el catálogo?")).toBeVisible({
      timeout: 10_000,
    });

    await clicConEfecto(
      () =>
        producto(page, "Pregabalina")
          .getByRole("button", { name: "Sin stock · Solicitar" })
          .click(),
      () =>
        expect(page.getByRole("dialog")).toContainText("Solicitud especial", {
          timeout: 5_000,
        }),
    );

    const solicitud = page.getByRole("dialog");
    await solicitud.getByRole("tab", { name: "Día siguiente" }).click();
    await solicitud.getByRole("checkbox", { name: /Adjuntar receta de/ }).click();
    await solicitud.getByRole("button", { name: "Enviar solicitud" }).click();

    await esperarToast(page, "Solicitud enviada");
    await expect(
      page.getByText(/Farmacia está revisando disponibilidad de Pregabalina/),
    ).toBeVisible({ timeout: 10_000 });

    // ------------------------------------------- Farmacia la cotiza
    await page.context().clearCookies();
    await iniciarSesion(page, CUENTAS.farmacia, /\/admin/);
    await page.goto("/admin/farmacia");

    await clicConEfecto(
      () => page.getByRole("tab", { name: /^Solicitudes/ }).click(),
      () =>
        expect(
          page.getByRole("list", { name: "Solicitudes especiales" }),
        ).toBeVisible({ timeout: 5_000 }),
    );

    // La solicitud sembrada también es de Mariana y también dice Pregabalina;
    // a la nueva la distingue que todavía espera respuesta.
    const tarjeta = items(page, "Solicitudes especiales")
      .filter({ hasText: "Mariana López Herrera" })
      .filter({ hasText: "Espera cotización" });

    // La receta que ella adjuntó es lo único clínico que ve farmacia.
    await expect(tarjeta).toContainText("Receta adjunta · Dr. Jorge Salinas");
    await expect(tarjeta).toContainText("Naproxeno");

    await tarjeta.getByLabel(/^Precio para/).fill("612");
    await tarjeta.getByLabel(/^Disponibilidad para/).fill("Disponible con proveedor");
    await tarjeta
      .getByLabel(/^Entrega estimada para/)
      .fill("Mañana antes de las 14:00");
    await tarjeta.getByRole("button", { name: "Enviar cotización" }).click();

    await esperarToast(page, /Cotización enviada · Mariana/);

    // ------------------------- Mariana acepta, paga y recibe el folio
    await page.context().clearCookies();
    await iniciarSesion(page, CUENTAS.paciente, /\/app$/);

    await page.goto("/app/notificaciones");
    await expect(
      page.getByText("Tu solicitud ya tiene cotización").first(),
    ).toBeVisible();

    await page.goto("/app/farmacia");
    await expect(page.getByText("Farmacia te cotizó")).toBeVisible();
    await expect(page.getByText("$612").first()).toBeVisible();

    await clicConEfecto(
      () => page.getByRole("button", { name: "Aceptar y agregar" }).click(),
      () => esperarToast(page, "Agregado a tu pedido"),
    );

    await page.getByRole("button", { name: /Ver pedido/ }).click();
    const pedido = page.getByRole("dialog");
    await expect(pedido).toContainText("Solicitud especial cotizada");
    await expect(
      pedido.getByRole("radio", { name: /Pick-up en clínica/ }),
    ).toBeChecked();

    await pedido.getByRole("button", { name: "Confirmar y pagar" }).click();
    await expect(pedido.getByText("¡Pedido confirmado!")).toBeVisible({
      timeout: 15_000,
    });

    const folio = (await pedido.textContent())?.match(/F-\d+/)?.[0];
    expect(folio).toBeTruthy();

    await pedido.getByRole("button", { name: "Entendido" }).click();

    // -------------------------- Farmacia lo prepara y lo deja listo
    await page.context().clearCookies();
    await iniciarSesion(page, CUENTAS.farmacia, /\/admin/);
    await page.goto("/admin/farmacia");

    await clicConEfecto(
      () =>
        enColumna(page, "Pagados", folio!)
          .getByRole("button", { name: "Comenzar preparación" })
          .click(),
      () => esperarToast(page, "En preparación"),
    );

    await clicConEfecto(
      () =>
        enColumna(page, "En preparación", folio!)
          .getByRole("button", { name: "Marcar listo para recoger" })
          .click(),
      () => esperarToast(page, "Listo para recoger"),
    );

    await expect(
      enColumna(page, "Listos o en camino", folio!),
    ).toBeVisible({ timeout: 10_000 });

    // ------------------------------ Mariana lo ve "Listo para recoger"
    await page.context().clearCookies();
    await iniciarSesion(page, CUENTAS.paciente, /\/app$/);
    await page.goto("/app/farmacia");

    const suyo = misPedidos(page).filter({ hasText: folio! });
    await expect(suyo).toContainText("Listo para recoger");
    await expect(
      suyo.getByRole("button", { name: "Mostrar el QR de recolección" }),
    ).toBeVisible();

    // ------------------------ Y se entrega en el mostrador por folio
    await page.context().clearCookies();
    await iniciarSesion(page, CUENTAS.farmacia, /\/admin/);
    await page.goto("/admin/farmacia");

    await clicConEfecto(
      async () => {
        await page.getByLabel("Folio del pedido").fill(folio!);
        await page.getByRole("button", { name: "Entregar" }).click();
      },
      () => esperarToast(page, `${folio} entregado a Mariana López Herrera`),
    );

    await expect(enColumna(page, "Entregados", folio!)).toBeVisible({
      timeout: 10_000,
    });
  });
});

test.describe("reglas del mostrador", () => {
  test.beforeAll(resembrar);

  test("un pedido que no está listo no se entrega por folio", async ({
    page,
  }) => {
    await iniciarSesion(page, CUENTAS.farmacia, /\/admin/);
    await page.goto("/admin/farmacia");

    // F-2040 está en "Pagados": todavía no se prepara.
    await clicConEfecto(
      async () => {
        await page.getByLabel("Folio del pedido").fill("F-2040");
        await page.getByRole("button", { name: "Entregar" }).click();
      },
      () =>
        // El anunciador de rutas de Next también es un `alert`, así que el
        // mensaje se busca por su texto.
        expect(page.getByText(/F-2040 todavía está en/)).toBeVisible({
          timeout: 5_000,
        }),
    );
  });

  test("el catálogo se edita desde el panel y se ve en la app", async ({
    page,
  }) => {
    await iniciarSesion(page, CUENTAS.farmacia, /\/admin/);
    await page.goto("/admin/farmacia");

    await clicConEfecto(
      () => page.getByRole("tab", { name: "Catálogo" }).click(),
      () =>
        expect(page.getByText("Catálogo e inventario")).toBeVisible({
          timeout: 5_000,
        }),
    );

    // La cuarta celda es Existencias; buscar "0" en toda la fila se cruzaría
    // con el precio.
    const fila = page.getByRole("row").filter({ hasText: "Pregabalina" });
    await expect(fila.getByRole("cell").nth(3)).toHaveText("0");

    await fila.getByRole("button", { name: "Editar" }).click();
    const dialogo = page.getByRole("dialog");
    await dialogo.getByLabel("Existencias").fill("12");
    await dialogo.getByRole("button", { name: "Guardar" }).click();

    await esperarToast(page, "Producto actualizado");
    await expect(
      page.getByRole("row").filter({ hasText: "Pregabalina" }).getByRole("cell").nth(3),
    ).toHaveText("12", { timeout: 10_000 });

    // Y en la app ya se puede agregar en vez de solicitar.
    await page.context().clearCookies();
    await iniciarSesion(page, CUENTAS.paciente, /\/app$/);
    await page.goto("/app/farmacia");

    await expect(
      producto(page, "Pregabalina").getByRole("button", {
        name: "Sin stock · Solicitar",
      }),
    ).toHaveCount(0);
  });
});

test("recepción no entra al panel de farmacia", async ({ page }) => {
  await iniciarSesion(page, CUENTAS.recepcion, /\/admin/);
  await page.goto("/admin/farmacia");

  // `requireAdminArea` la manda a /admin, que a su vez la lleva a su área.
  await expect(page).not.toHaveURL(/\/admin\/farmacia/);
  await expect(
    page.getByRole("heading", { name: "Farmacia", level: 1 }),
  ).toHaveCount(0);
});
