import assert from "node:assert/strict";
import { test } from "node:test";
import { AFP_PCT, computePayroll, defaultTitle, hasSocial, netOf, periodLabel, SFS_PCT, socialDeductions, suggestPeriods } from "./payroll.ts";
import type { SaleIn } from "./reports.ts";

const item = (employee_id: string | null, total: number, commission_pct: number | null = null, description = "Servicio") =>
  ({ description, total, service_id: null, category_name: "", employee_id, employee_name: "", commission_pct });
const sale = (n: number, o: Partial<SaleIn> & { items: SaleIn["items"] }): SaleIn => ({
  id: `s${n}`, sale_number: `V-${n}`, completed_at: `2026-10-0${n}T15:00:00Z`, total: 0, subtotal: 0, discount: 0, tip: 0,
  payment_status: "pagado", client_id: null, client_name: "", employee_id: null, employee_name: "", payments: [], ...o,
});
const opts = { employeeCommission: { ana: 40, carla: 50 } as Record<string, number>, onlyPaid: true, includeTips: true };

test("comisión: usa el % de la línea y, si no tiene, el de la especialista", () => {
  const r = computePayroll([sale(1, { items: [item("ana", 1000, 30), item("ana", 500), item("carla", 200)] })], opts);
  assert.equal(r.get("ana")!.commission, 300 + 200); // 1000×30% + 500×40%
  assert.equal(r.get("ana")!.salesTotal, 1500);
  assert.equal(r.get("ana")!.servicesCount, 2);
  assert.equal(r.get("carla")!.commission, 100);
});

test("las ventas reembolsadas nunca cuentan; las pendientes solo si no se pide «solo cobradas»", () => {
  const sales = [
    sale(1, { items: [item("ana", 1000)] }),
    sale(2, { items: [item("ana", 1000)], payment_status: "reembolsado" }),
    sale(3, { items: [item("ana", 1000)], payment_status: "pendiente" }),
    sale(4, { items: [item("ana", 1000)], payment_status: "parcial" }),
  ];
  assert.equal(computePayroll(sales, opts).get("ana")!.salesTotal, 1000);
  assert.equal(computePayroll(sales, { ...opts, onlyPaid: false }).get("ana")!.salesTotal, 3000);
});

test("propinas: se reparten en proporción a lo que vendió cada una en esa venta", () => {
  const r = computePayroll([sale(1, { tip: 300, items: [item("ana", 600), item("carla", 300)] })], opts);
  assert.equal(r.get("ana")!.tips, 200);
  assert.equal(r.get("carla")!.tips, 100);
});

test("propinas: sin artículos con especialista, es de quien atendió la venta; sin nadie, no se asigna", () => {
  const r = computePayroll([sale(1, { tip: 100, employee_id: "ana", items: [] }), sale(2, { tip: 50, items: [] })], opts);
  assert.equal(r.get("ana")!.tips, 100);
  assert.equal(r.size, 1);
});

test("propinas: se pueden dejar fuera", () => {
  const r = computePayroll([sale(1, { tip: 300, items: [item("ana", 600)] })], { ...opts, includeTips: false });
  assert.equal(r.get("ana")!.tips, 0);
});

test("un artículo sin especialista se atribuye a quien atendió la venta; si no hay nadie, se ignora", () => {
  const r = computePayroll([sale(1, { employee_id: "carla", items: [item(null, 400)] }), sale(2, { items: [item(null, 900)] })], opts);
  assert.equal(r.get("carla")!.commission, 200);
  assert.equal(r.size, 1);
});

test("sin comisión configurada: suma ventas pero no comisión; el detalle queda ordenado por fecha", () => {
  const r = computePayroll([sale(2, { items: [item("zoe", 100, null, "B")] }), sale(1, { items: [item("zoe", 50, null, "A")] })], opts);
  const z = r.get("zoe")!;
  assert.equal(z.salesTotal, 150); assert.equal(z.commission, 0);
  assert.deepEqual(z.detail.map((d) => d.description), ["A", "B"]);
});

test("redondea a centavos sin acumular error", () => {
  const r = computePayroll([sale(1, { tip: 100, items: [item("ana", 1, 33.33), item("carla", 1), item("zoe", 1)] })], opts);
  assert.equal(r.get("ana")!.commission, 0.33);
  assert.ok(Math.abs(r.get("ana")!.tips + r.get("carla")!.tips + r.get("zoe")!.tips - 100) < 0.02);
});

test("neto = base + comisión + propinas + bonos − descuentos", () => {
  assert.equal(netOf({ base_salary: 5000, commission: 3200.5, tips: 800, bonus: 500, deductions: 1000.25 }), 8500.25);
});

test("SFS y AFP: los porcentajes de ley son 3.04 % y 2.87 %", () => {
  assert.equal(SFS_PCT, 3.04);
  assert.equal(AFP_PCT, 2.87);
});

test("SFS y AFP: quincena de 7,000 → 212.80 de seguro de salud y 200.90 de AFP", () => {
  const s = socialDeductions({ base_salary: 7000, commission: 0, sfsPct: SFS_PCT, afpPct: AFP_PCT, withhold: true });
  assert.deepEqual(s, { taxable: 7000, sfs: 212.8, afp: 200.9 });
  assert.equal(netOf({ base_salary: 7000, commission: 0, tips: 0, bonus: 0, deductions: 0, sfs: s.sfs, afp: s.afp }), 6586.3); // 7,000 − 413.70
});

test("SFS y AFP: se calculan sobre sueldo base + comisión (sin propinas ni bonos) y se redondean al centavo", () => {
  const s = socialDeductions({ base_salary: 7000, commission: 1234.56, sfsPct: SFS_PCT, afpPct: AFP_PCT, withhold: true });
  assert.equal(s.taxable, 8234.56);
  assert.equal(s.sfs, 250.33); // 8234.56 × 3.04 % = 250.330624
  assert.equal(s.afp, 236.33); // 8234.56 × 2.87 % = 236.331872
  // las propinas y los bonos no cambian la base: el neto los suma sin pagar SFS ni AFP sobre ellos
  assert.equal(netOf({ base_salary: 7000, commission: 1234.56, tips: 300, bonus: 500, deductions: 0, sfs: s.sfs, afp: s.afp }), 8547.9); // 8234.56 + 300 + 500 − 250.33 − 236.33
});

test("SFS y AFP: a quien no cotiza no se le descuenta nada, y una nómina vieja (0 %) tampoco", () => {
  assert.deepEqual(socialDeductions({ base_salary: 7000, commission: 500, sfsPct: SFS_PCT, afpPct: AFP_PCT, withhold: false }), { taxable: 7500, sfs: 0, afp: 0 });
  assert.deepEqual(socialDeductions({ base_salary: 7000, commission: 0, sfsPct: 0, afpPct: 0, withhold: true }), { taxable: 7000, sfs: 0, afp: 0 });
  assert.deepEqual(socialDeductions({ base_salary: 0, commission: 0, sfsPct: SFS_PCT, afpPct: AFP_PCT, withhold: true }), { taxable: 0, sfs: 0, afp: 0 });
});

test("SFS y AFP: solo las nóminas con porcentajes los muestran (las anteriores se ven como siempre)", () => {
  assert.equal(hasSocial({ sfs_pct: 3.04, afp_pct: 2.87 }), true);
  assert.equal(hasSocial({ sfs_pct: 0, afp_pct: 0 }), false);
  assert.equal(netOf({ base_salary: 100, commission: 0, tips: 0, bonus: 0, deductions: 0 }), 100); // sin sfs/afp cuentan como 0
});

test("períodos sugeridos: quincena anterior según el día del mes", () => {
  const a = suggestPeriods("2026-10-20");
  assert.deepEqual([a[0].start, a[0].end], ["2026-10-01", "2026-10-15"]);
  const b = suggestPeriods("2026-10-06");
  assert.deepEqual([b[0].start, b[0].end], ["2026-09-16", "2026-09-30"]);
  const c = suggestPeriods("2026-01-05");
  assert.deepEqual([c[0].start, c[0].end], ["2025-12-16", "2025-12-31"]);
  assert.deepEqual([c[1].start, c[1].end], ["2025-12-01", "2025-12-31"]); // mes anterior
});

test("semana anterior: de lunes a domingo", () => {
  const w = suggestPeriods("2026-10-06").find((p) => p.key === "week-prev")!; // martes
  assert.deepEqual([w.start, w.end], ["2026-09-28", "2026-10-04"]);
  const s = suggestPeriods("2026-10-04").find((p) => p.key === "week-prev")!; // domingo
  assert.deepEqual([s.start, s.end], ["2026-09-21", "2026-09-27"]);
});

test("títulos y rangos legibles", () => {
  assert.equal(defaultTitle("2026-10-01", "2026-10-15"), "Quincena 1–15 de octubre 2026");
  assert.equal(defaultTitle("2026-10-16", "2026-10-31"), "Quincena 16–31 de octubre 2026");
  assert.equal(defaultTitle("2026-02-01", "2026-02-28"), "Nómina de febrero 2026");
  assert.equal(defaultTitle("2026-10-05", "2026-10-12"), "Nómina 5–12 de octubre de 2026");
  assert.equal(periodLabel("2026-09-28", "2026-10-04"), "28 sep – 4 oct de 2026");
  assert.equal(periodLabel("2026-10-06", "2026-10-06"), "6 de octubre de 2026");
});

test("equipo: cada especialista cobra comisión sobre SU parte del servicio y la propina se reparte según lo que vendió cada una", () => {
  // Manicure de RD$ 600 atendido por Ana y Carla (300 cada una) + pedicure de 700 solo de Ana; propina de 130
  const team = { ...item("ana", 300, 40, "Manicure"), team_id: "t1" };
  const r = computePayroll([sale(1, { tip: 130, items: [team, { ...item("carla", 300, null, "Manicure"), team_id: "t1" }, item("ana", 700, 40, "Pedicure")] })], opts);
  assert.equal(r.get("ana")!.salesTotal, 1000);
  assert.equal(r.get("ana")!.commission, 400); // (300 + 700) × 40 %
  assert.equal(r.get("carla")!.commission, 150); // 300 × 50 % (comisión de la especialista)
  assert.equal(r.get("ana")!.servicesCount, 2); assert.equal(r.get("carla")!.servicesCount, 1); // cada una cuenta los servicios en los que participó
  assert.equal(r.get("ana")!.tips + r.get("carla")!.tips, 130);
  assert.equal(r.get("carla")!.tips, 30); // 130 × 300 / 1300
});
