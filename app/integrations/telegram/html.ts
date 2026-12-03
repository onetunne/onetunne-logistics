/**
 * Етап 8 (S8-1B): HTML для Telegram (parse_mode "HTML") — екранування, поділ довгого тексту, обрізання підпису
 * (docs/stage8-design.md §6).
 *
 * Документація (docs/stage8-handoffs/research/telegram-render-facts.md):
 * - T98 / T99: символи `<`, `>`, `&` поза тегами й сутностями замінюються сутностями; іменовані сутності — ЛИШЕ
 *   `&lt; &gt; &amp; &quot;`, числові — усі;
 * - T67 / T73: текст повідомлення — 1–4096 символів ПІСЛЯ розбору сутностей (теги не рахуються, сутність — один символ);
 *   T82: підпис документа — 0–1024.
 * «Символ» рахуємо як кодову одиницю UTF-16 (String.length): це не менше за кількість кодових точок, тож межа ніколи не
 * перевищується (точне правило підрахунку в документації — НЕ ЗНАЙДЕНО).
 *
 * Ядро (render.ts) формує лише теги b, i, code, a href і переноси рядків; поділ відбувається лише на переносі рядка ПОЗА
 * тегами. Рядок, довший за межу, ділиться за пробілом (або посимвольно) з закриттям і повторним відкриттям тегів — кожна
 * частина лишається коректним HTML. Чистий модуль: без мережі, бази й React.
 */
import { TELEGRAM_LIMITS } from "./limits";

/** T99: чотири іменовані сутності, які підтримує Telegram. */
const NAMED_ENTITY_CHAR: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"' };

/**
 * Екранування динамічного значення (номер, назва, адреса) для тексту й атрибутів: `&`, `<`, `>` (T98) і `"` (для
 * href="…"). Лише іменовані сутності, які підтримує Telegram (T99).
 */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"));
}

// ---------------------------------------------------------------------------------------------------------------
// Розбір на неподільні атоми (тег, сутність, кодова точка, перенос рядка)
// ---------------------------------------------------------------------------------------------------------------

type Atom =
  | { kind: "open"; raw: string; name: string }
  | { kind: "close"; raw: string; name: string }
  | { kind: "void"; raw: string }
  | { kind: "text"; raw: string; len: number; space: boolean }
  | { kind: "nl" };

const TAG_CLOSE_RE = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>$/;
const TAG_VOID_RE = /^<([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*)?\/>$/;
const TAG_OPEN_RE = /^<([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*)?>$/;
const ENTITY_RE = /^&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/;

/** Видима довжина сутності після розбору: іменована з T99 і числова — 1 символ (2 для кодової точки поза BMP). */
function entityLength(m: RegExpExecArray): number {
  if (m[1] !== undefined || m[2] !== undefined) {
    const cp = m[1] !== undefined ? Number(m[1]) : Number.parseInt(m[2]!, 16);
    return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp).length : m[0].length;
  }
  // Невідома іменована сутність (Telegram її не підтримує) — рахуємо як є (з запасом).
  return Object.hasOwn(NAMED_ENTITY_CHAR, m[3]!) ? 1 : m[0].length;
}

function tokenize(html: string): Atom[] {
  const out: Atom[] = [];
  let i = 0;
  while (i < html.length) {
    const ch = html[i]!;
    if (ch === "\n") {
      out.push({ kind: "nl" });
      i += 1;
      continue;
    }
    if (ch === "<") {
      const end = html.indexOf(">", i + 1);
      const raw = end === -1 ? "" : html.slice(i, end + 1);
      if (raw && !raw.slice(1).includes("<")) {
        const close = TAG_CLOSE_RE.exec(raw);
        if (close) {
          out.push({ kind: "close", raw, name: close[1]!.toLowerCase() });
          i = end + 1;
          continue;
        }
        if (TAG_VOID_RE.test(raw)) {
          out.push({ kind: "void", raw });
          i = end + 1;
          continue;
        }
        const open = TAG_OPEN_RE.exec(raw);
        if (open) {
          out.push({ kind: "open", raw, name: open[1]!.toLowerCase() });
          i = end + 1;
          continue;
        }
      }
      // Не тег (некоректний HTML) — звичайний символ.
      out.push({ kind: "text", raw: ch, len: 1, space: false });
      i += 1;
      continue;
    }
    if (ch === "&") {
      const m = ENTITY_RE.exec(html.slice(i, i + 40));
      if (m) {
        out.push({ kind: "text", raw: m[0], len: entityLength(m), space: false });
        i += m[0].length;
        continue;
      }
      out.push({ kind: "text", raw: ch, len: 1, space: false });
      i += 1;
      continue;
    }
    const s = String.fromCodePoint(html.codePointAt(i)!);
    out.push({ kind: "text", raw: s, len: s.length, space: /\s/u.test(s) });
    i += s.length;
  }
  return out;
}

const atomLength = (a: Atom): number => (a.kind === "text" ? a.len : a.kind === "nl" ? 1 : 0);

/** Чи атом — видимий непробільний символ (сутність — за її символом: &#32; — пробіл, &amp; — ні). */
function isVisibleChar(a: Atom): boolean {
  if (a.kind !== "text" || a.space) return false;
  const m = a.raw.startsWith("&") ? ENTITY_RE.exec(a.raw) : null;
  if (!m || (m[1] === undefined && m[2] === undefined)) return true;
  const cp = m[1] !== undefined ? Number(m[1]) : Number.parseInt(m[2]!, 16);
  return !(cp >= 0 && cp <= 0x10ffff && /^\s$/u.test(String.fromCodePoint(cp)));
}

/** Чи є в HTML хоч один видимий непробільний символ (Telegram не надсилає порожній текст і текст із самих пробілів). */
const hasVisibleText = (atoms: readonly Atom[]): boolean => atoms.some(isVisibleChar);
const lengthOf = (atoms: readonly Atom[]): number => atoms.reduce((sum, a) => sum + atomLength(a), 0);
const serialize = (a: Atom): string => (a.kind === "nl" ? "\n" : a.raw);
const join = (atoms: readonly Atom[]): string => atoms.map(serialize).join("");

interface OpenTag {
  name: string;
  raw: string;
}

/** Стек відкритих тегів після атома (закриття знімає найближчий відкритий тег з тією ж назвою). */
function applyToStack(stack: OpenTag[], a: Atom): OpenTag[] {
  if (a.kind === "open") return [...stack, { name: a.name, raw: a.raw }];
  if (a.kind === "close") {
    for (let k = stack.length - 1; k >= 0; k--) if (stack[k]!.name === a.name) return stack.slice(0, k);
  }
  return stack;
}

const closing = (stack: readonly OpenTag[]): string => [...stack].reverse().map((t) => `</${t.name}>`).join("");

/** Видима довжина HTML після розбору сутностей (T67): теги не рахуються, сутність — 1 символ, перенос — 1. */
export function htmlVisibleLength(html: string): number {
  return lengthOf(tokenize(html));
}

/** Рядки верхнього рівня: поділ лише на переносі рядка поза будь-яким тегом. */
function topLevelLines(atoms: readonly Atom[]): Atom[][] {
  const lines: Atom[][] = [[]];
  let stack: OpenTag[] = [];
  for (const a of atoms) {
    if (a.kind === "nl" && stack.length === 0) {
      lines.push([]);
      continue;
    }
    lines[lines.length - 1]!.push(a);
    stack = applyToStack(stack, a);
  }
  return lines;
}

/**
 * Поділ одного завеликого рядка на частини ≤ limit: перевага — останній пробіл / перенос у другій половині частини,
 * інакше — межа атома. Відкриті теги закриваються в кінці частини й повторно відкриваються на початку наступної.
 */
function hardSplit(atoms: readonly Atom[], limit: number): string[] {
  const chunks: string[] = [];
  let stack: OpenTag[] = [];
  let i = 0;
  while (i < atoms.length) {
    const reopened = stack;
    let s = stack;
    const taken: Atom[] = [];
    let len = 0;
    let breakAt = -1;
    let breakStack = s;
    let breakI = i;
    while (i < atoms.length) {
      const a = atoms[i]!;
      const al = atomLength(a);
      if (len + al > limit) break;
      taken.push(a);
      len += al;
      i += 1;
      s = applyToStack(s, a);
      if (a.kind === "nl" || (a.kind === "text" && a.space)) {
        breakAt = taken.length;
        breakStack = s;
        breakI = i;
      }
    }
    if (i < atoms.length && breakAt > 0 && breakAt * 2 >= taken.length) {
      taken.length = breakAt;
      s = breakStack;
      i = breakI;
    }
    if (taken.length === 0) {
      // Атом, довший за межу (неможливо при limit ≥ 2), — захист від нескінченного циклу.
      const a = atoms[i]!;
      taken.push(a);
      s = applyToStack(s, a);
      i += 1;
    }
    chunks.push(reopened.map((t) => t.raw).join("") + join(taken) + closing(s));
    stack = s;
  }
  return chunks;
}

/**
 * Поділ HTML-тексту на повідомлення, кожне ≤ limit видимих символів (T67). Ділиться лише на переносі рядка поза тегами;
 * перенос на межі частин не повторюється; порожні рядки на початку й у кінці частини відкидаються. Текст у межах ліміту
 * повертається без змін (один елемент). Порожньої частини чи частини з самих пробілів / тегів НІКОЛИ немає (D14):
 * такі частини поділу відкидаються, а текст без жодного видимого символу дає [] (надсилати нічого).
 */
export function splitHtmlMessage(html: string, limit: number = TELEGRAM_LIMITS.messageTextMax): string[] {
  if (!Number.isInteger(limit) || limit < 2) throw new RangeError("splitHtmlMessage: limit must be an integer ≥ 2");
  const atoms = tokenize(html);
  if (!hasVisibleText(atoms)) return [];
  if (lengthOf(atoms) <= limit) return [html];
  const parts: string[] = [];
  let cur: Atom[][] = [];
  let curLen = 0;
  const flush = () => {
    while (cur.length > 0 && cur[cur.length - 1]!.length === 0) cur.pop();
    if (cur.length > 0) parts.push(cur.map(join).join("\n"));
    cur = [];
    curLen = 0;
  };
  for (const line of topLevelLines(atoms)) {
    if (cur.length === 0 && line.length === 0) continue;
    const len = lengthOf(line);
    if (len > limit) {
      flush();
      parts.push(...hardSplit(line, limit));
      continue;
    }
    const add = (cur.length > 0 ? 1 : 0) + len;
    if (curLen + add > limit) {
      flush();
      if (line.length === 0) continue;
      cur = [line];
      curLen = len;
    } else {
      cur.push(line);
      curLen += add;
    }
  }
  flush();
  return parts.filter((p) => hasVisibleText(tokenize(p)));
}

/**
 * Поділ на дві частини на ОСТАННЬОМУ переносі рядка поза тегами (для повідомлення, якому потрібні дві різні клавіатури:
 * у Telegram одне повідомлення має лише одну reply_markup — T71). null — переносу поза тегами немає (або одна з частин
 * була б без видимого тексту).
 */
export function splitAtLastLineBreak(html: string): [string, string] | null {
  const lines = topLevelLines(tokenize(html));
  for (let k = lines.length - 1; k >= 1; k--) {
    const head = lines.slice(0, k);
    const tail = lines.slice(k);
    if (hasVisibleText(head.flat()) && hasVisibleText(tail.flat())) return [head.map(join).join("\n"), tail.map(join).join("\n")];
  }
  return null;
}

/**
 * Обрізання підпису документа до max видимих символів (T82: 0–1024): не всередині тегу чи сутності, з «…» і закриттям
 * відкритих тегів. Підпис у межах ліміту повертається без змін.
 */
export function truncateCaption(html: string, max: number = TELEGRAM_LIMITS.captionMax): string {
  const atoms = tokenize(html);
  if (lengthOf(atoms) <= max) return html;
  if (max < 1) return "";
  const budget = max - 1; // місце для «…»
  const taken: Atom[] = [];
  let len = 0;
  let stack: OpenTag[] = [];
  for (const a of atoms) {
    const al = atomLength(a);
    if (len + al > budget) break;
    taken.push(a);
    len += al;
    stack = applyToStack(stack, a);
  }
  return `${join(taken)}…${closing(stack)}`;
}

/**
 * Обрізання звичайного тексту (без HTML) до max кодових одиниць UTF-16, не розриваючи сурогатну пару: текст відповіді на
 * кнопку (T78: 0–200), підказка поля введення (T52 / T55: 1–64).
 */
export function truncatePlain(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max < 1) return "";
  let cut = max - 1;
  const code = text.charCodeAt(cut - 1);
  if (cut > 0 && code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}…`;
}
