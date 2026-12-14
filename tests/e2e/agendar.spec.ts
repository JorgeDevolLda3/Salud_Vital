import { expect, test } from "@playwright/test";
import {
  clicConEfecto,
  CUENTAS,
  iniciarSesion,
  primerHorarioLibre,
  resembrar,
} from "./apoyo";

/** Criterio de aceptación §17.3: agendar recorriendo los 3 pasos y pagando. */

test.beforeAll(resembrar);

test.beforeEach(async ({ page }) => {
  await iniciarSesion(page, CUENTAS.paciente, /\/app$/);
  await page.goto("/app/agendar");
});

async function elegirServicio(page: import("@playwright/test").Page, nombre: string) {
  await expect(page.getByText("Paso 1 de 3")).toBeVisible();
  await clicConEfecto(
    () => page.getByRole("radio", { name: new RegExp(nombre) }).first().click(),
    () =>
      expect(page.getByRole("button", { name: "Continuar" })).toBeEnabled({
        timeout: 3_000,
      }),
  );
  await page.getByRole("button", { name: "Continuar" }).click();
}

async function elegirHorario(page: import("@playwright/test").Page) {
  await expect(page.getByText("Paso 2 de 3")).toBeVisible();
  const horario = primerHorarioLibre(page);
  await expect(horario).toBeVisible();
  await horario.click();
  await page.getByRole("button", { name: "Continuar" }).click();
  await expect(page.getByText("Paso 3 de 3")).toBeVisible();
}

test("el paso 1 muestra los seis servicios con su precio", async ({ page }) => {
  for (const [servicio, precio] of [
    ["Fisioterapia", "$650"],
    ["Nutrición", "$550"],
    ["Psicología", "$800"],
    ["Medicina general", "$700"],
    ["Especialidades", "$1,100"],
    ["Laboratorio", "$450"],
  ]) {
    await expect(page.getByText(servicio, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(precio, { exact: true }).first()).toBeVisible();
  }
});

test("los horarios no disponibles quedan deshabilitados", async ({ page }) => {
  await elegirServicio(page, "Fisioterapia");

  const horarios = page.getByRole("radio", { name: /^\d\d:\d\d$/ });
  await expect(horarios.first()).toBeVisible();

  // Debe haber al menos uno utilizable; los ocupados van deshabilitados.
  const total = await horarios.count();
  expect(total).toBeGreaterThan(0);

  for (let i = 0; i < total; i++) {
    const boton = horarios.nth(i);
    if (await boton.isDisabled()) {
      await expect(boton).toHaveCSS("text-decoration-line", /line-through/);
    }
  }
});

test("paga en línea y llega a la pantalla de éxito", async ({ page }) => {
  await elegirServicio(page, "Medicina general");
  await elegirHorario(page);

  await expect(page.getByText("Medicina general").first()).toBeVisible();
  await expect(page.getByText("$700 MXN").first()).toBeVisible();
  await expect(page.getByText(/Pago cifrado mediante pasarela segura/)).toBeVisible();

  // Ya no se pide CVV: la tarjeta guardada se cobra contra la pasarela.
  await page.getByRole("button", { name: /Pagar \$700 MXN/ }).click();

  await expect(page.getByText("¡Cita agendada!")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("link", { name: "Ver mis citas" })).toBeVisible();

  await page.getByRole("link", { name: "Ver mis citas" }).click();
  await expect(page).toHaveURL(/\/app\/citas$/);
  // En la tarjeta de cita el área va con su etiqueta corta.
  await expect(
    page.locator("article").filter({ hasText: "Dr. Jorge Salinas" }).first(),
  ).toBeVisible();
});

test("una tarjeta rechazada deja al paciente en el paso 3 con el error", async ({
  page,
}) => {
  await elegirServicio(page, "Nutrición");
  await elegirHorario(page);

  /*
   * La tarjeta terminada en 0002 siempre rechaza: son los cuatro dígitos de
   * la tarjeta de prueba de Stripe, y el mock imita ese rechazo, así que esta
   * prueba vale contra las dos pasarelas.
   */
  await page.getByRole("radio", { name: /0002/ }).click();
  await page.getByRole("button", { name: /Pagar \$550 MXN/ }).click();

  await expect(page.getByText(/rechazó la tarjeta/)).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByText("Paso 3 de 3")).toBeVisible();
});

test("pago en recepción deja la cita por confirmar", async ({ page }) => {
  await elegirServicio(page, "Fisioterapia");
  await elegirHorario(page);

  await page.getByText("Pago en recepción").click();
  await expect(page.getByText(/Pagas al llegar a la clínica/)).toBeVisible();

  await page.getByRole("button", { name: "Confirmar cita" }).click();

  await expect(page.getByText("¡Cita agendada!")).toBeVisible({ timeout: 20_000 });
  await page.getByRole("link", { name: "Ver mis citas" }).click();
  await expect(page.getByText("Por confirmar").first()).toBeVisible();
});
