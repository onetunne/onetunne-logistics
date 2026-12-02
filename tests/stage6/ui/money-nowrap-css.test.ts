/**
 * Етап 6, S5 (R9-35): сума (MoneyValue, `.ot-money__amount`) ніколи не розривається посеред числа. До виправлення
 * `overflow-wrap: anywhere` дозволяв перенос між будь-якими символами й зменшував мінімальну ширину колонок таблиці:
 * у «Фінанси → Замовлення» на 820–1280 px колонки стискалися, і суми читалися як «-73,1» + «3 грн». Тепер сума —
 * `white-space: nowrap`, жодне правило не дозволяє її розрив, а широка таблиця прокручується всередині `.ot-dt__scroll`.
 * Перевірка в браузері (Playwright, зібране демо, uk/en, 320/375/820/1024/1280): 0 розривів сум (до виправлення — 35
 * на сторінці замовлень), горизонтальної прокрутки сторінки немає — див. hand-off P5b.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = fs.readFileSync(path.resolve("app/ui/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Тіла всіх правил, селектор яких містить `needle` (зокрема в @media). */
function rulesFor(needle: string): Array<{ selector: string; body: string }> {
  const out: Array<{ selector: string; body: string }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(css); m; m = re.exec(css)) {
    const selector = m[1]!.trim();
    if (selector.split(",").some((s) => s.includes(needle))) out.push({ selector, body: m[2]! });
  }
  return out;
}

describe("R9-35: money amounts never break mid-number", () => {
  it(".ot-money__amount is white-space: nowrap and no rule lets it break anywhere", () => {
    const rules = rulesFor(".ot-money__amount");
    expect(rules.length).toBeGreaterThan(0);
    const base = rules.find((r) => r.selector === ".ot-money__amount");
    expect(base?.body).toMatch(/white-space:\s*nowrap/);
    for (const r of rules) {
      expect(r.body, r.selector).not.toMatch(/overflow-wrap:\s*anywhere/);
      expect(r.body, r.selector).not.toMatch(/word-break:\s*break-all/);
      expect(r.body, r.selector).not.toMatch(/white-space:\s*(normal|pre-wrap|break-spaces)/);
    }
  });

  it("a whole .ot-money block does not force breaks either (only the original-currency / rate sublines wrap)", () => {
    for (const r of rulesFor(".ot-money")) {
      if (/\.ot-money__(original|rate|state)/.test(r.selector) && !r.selector.includes(".ot-money__amount")) continue;
      expect(r.body, r.selector).not.toMatch(/overflow-wrap:\s*anywhere|word-break:\s*break-all/);
    }
  });

  it("wide tables scroll inside their container on desktop (not shrink, not clip)", () => {
    const scroll = rulesFor(".ot-dt__scroll").find((r) => r.selector === ".ot-dt__scroll");
    expect(scroll?.body).toMatch(/overflow-x:\s*auto/);
    for (const r of rulesFor(".ot-dt__table")) expect(r.body, r.selector).not.toMatch(/table-layout:\s*fixed/);
  });
});
