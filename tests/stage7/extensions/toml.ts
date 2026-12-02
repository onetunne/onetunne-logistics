/**
 * Етап 7 (S7-5): мінімальний розбір TOML для тестів розширень (у залежностях немає бібліотеки TOML).
 * Підтримує лише те, що є в shopify.app.toml і shopify.extension.toml застосунку: коментарі, [таблиця], [[масив.таблиць]]
 * (з правилом TOML «останній елемент масиву»), ключ = "рядок" | ціле | true/false | [однорядковий масив]. Будь-що інше
 * (багаторядкові рядки, вбудовані таблиці, дати) — помилка, щоб тест не мовчки пропустив незнайомий синтаксис.
 */
export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

function stripComment(line: string): string {
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && inString) {
      i++;
      continue;
    }
    if (c === '"') inString = !inString;
    if (c === "#" && !inString) return line.slice(0, i);
  }
  return line;
}

function parseString(src: string, at: number): [string, number] {
  if (src[at] !== '"') throw new Error(`TOML: expected string at ${at} in «${src}»`);
  let out = "";
  for (let i = at + 1; i < src.length; i++) {
    const c = src[i]!;
    if (c === '"') return [out, i + 1];
    if (c === "\\") {
      const n = src[++i];
      if (n === "n") out += "\n";
      else if (n === "t") out += "\t";
      else if (n === '"' || n === "\\") out += n;
      else if (n === "u") {
        out += String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16));
        i += 4;
      } else throw new Error(`TOML: unsupported escape \\${n}`);
      continue;
    }
    out += c;
  }
  throw new Error(`TOML: unterminated string in «${src}»`);
}

function parseValue(src: string, at: number): [TomlValue, number] {
  const s = src.slice(at);
  if (s.startsWith('"""') || s.startsWith("'")) throw new Error(`TOML: unsupported string form in «${src}»`);
  if (s.startsWith('"')) return parseString(src, at);
  if (s.startsWith("[")) {
    const arr: TomlValue[] = [];
    let i = at + 1;
    for (;;) {
      while (src[i] === " " || src[i] === ",") i++;
      if (src[i] === "]") return [arr, i + 1];
      if (i >= src.length) throw new Error(`TOML: unterminated array in «${src}»`);
      const [v, next] = parseValue(src, i);
      arr.push(v);
      i = next;
    }
  }
  const m = /^(true|false|-?\d+)/.exec(s);
  if (!m) throw new Error(`TOML: unsupported value in «${src}»`);
  const raw = m[1]!;
  return [raw === "true" ? true : raw === "false" ? false : Number(raw), at + raw.length];
}

function resolve(root: TomlTable, path: string[], arrayTable: boolean): TomlTable {
  let cur: TomlTable = root;
  path.forEach((seg, idx) => {
    const last = idx === path.length - 1;
    const existing = cur[seg];
    if (last && arrayTable) {
      if (existing !== undefined && !Array.isArray(existing)) throw new Error(`TOML: ${path.join(".")} is not an array of tables`);
      const arr = (existing as TomlValue[] | undefined) ?? [];
      const table: TomlTable = {};
      arr.push(table);
      cur[seg] = arr;
      cur = table;
      return;
    }
    if (Array.isArray(existing)) {
      const tail = existing[existing.length - 1];
      if (!tail || typeof tail !== "object" || Array.isArray(tail)) throw new Error(`TOML: ${seg} has no table element`);
      cur = tail as TomlTable;
      return;
    }
    if (existing === undefined) {
      const table: TomlTable = {};
      cur[seg] = table;
      cur = table;
      return;
    }
    if (typeof existing !== "object") throw new Error(`TOML: ${seg} is a value, not a table`);
    cur = existing as TomlTable;
  });
  return cur;
}

export function parseToml(text: string): TomlTable {
  const root: TomlTable = {};
  let current = root;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    let m = /^\[\[([A-Za-z0-9_.-]+)\]\]$/.exec(line);
    if (m) {
      current = resolve(root, m[1]!.split("."), true);
      continue;
    }
    m = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line);
    if (m) {
      current = resolve(root, m[1]!.split("."), false);
      continue;
    }
    m = /^([A-Za-z0-9_-]+)\s*=\s*/.exec(line);
    if (!m) throw new Error(`TOML: unsupported line «${rawLine}»`);
    const key = m[1]!;
    if (key in current) throw new Error(`TOML: duplicate key ${key}`);
    const [value, end] = parseValue(line, m[0].length);
    if (line.slice(end).trim()) throw new Error(`TOML: trailing characters in «${rawLine}»`);
    current[key] = value;
  }
  return root;
}
