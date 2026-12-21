export interface GtRow {
  no: number;
  qty: number;
  comment: string;
  value: string;
  designator: string;
  refs: string[];
  footprint: string;
  mpn: string;
  manufacturer: string;
  supplierPart: string;
}

function expandRefToken(token: string): string[] {
  const t = token.trim().toUpperCase();
  if (!t) return [];
  const range = t.match(/^([A-Z]+)(\d+)(?:[-~]([A-Z]*)(\d+))$/);
  if (range) {
    const prefix = range[1];
    const start = Number(range[2]);
    const endPrefix = range[3] || prefix;
    const end = Number(range[4]);
    if (endPrefix === prefix && Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 500) {
      const out: string[] = [];
      for (let n = start; n <= end; n += 1) out.push(`${prefix}${n}`);
      return out;
    }
  }
  return [t];
}

export function splitRefs(raw: string): string[] {
  const out: string[] = [];
  for (const part of String(raw ?? "").split(/[,\s，、;；]+/)) {
    if (!part) continue;
    out.push(...expandRefToken(part));
  }
  return [...new Set(out)];
}

function parseDelimited(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, "");
  const firstLine = clean.split(/\r?\n/)[0] ?? "";
  const delimiter = firstLine.includes("\t") ? "\t" : firstLine.includes(";") ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else if (ch !== "\r") field += ch;
  }
  row.push(field);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

export function parseGtTsv(text: string): GtRow[] {
  const rows = parseDelimited(text);
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (...names: string[]): number => {
    for (const name of names) {
      const i = header.indexOf(name);
      if (i >= 0) return i;
    }
    return -1;
  };
  const c = {
    qty: idx("quantity", "qty", "数量"),
    comment: idx("comment", "名称"),
    designator: idx("designator", "references", "refs", "位号"),
    footprint: idx("footprint", "封装"),
    value: idx("value", "值"),
    mpn: idx("manufacturer part", "mpn", "型号"),
    manufacturer: idx("manufacturer", "制造商"),
    supplierPart: idx("supplier part", "lcsc", "供应商编号"),
  };
  const out: GtRow[] = [];
  rows.slice(1).forEach((r, i) => {
    const get = (j: number) => (j >= 0 ? String(r[j] ?? "").trim() : "");
    const comment = get(c.comment);
    const value = get(c.value);
    const designator = get(c.designator);
    if (!comment && !value && !designator) return;
    const qtyText = get(c.qty);
    const refs = splitRefs(designator);
    const effectiveValue = value || comment;
    out.push({
      no: i + 1,
      qty: qtyText ? Math.max(1, Number(qtyText) || 1) : Math.max(1, refs.length),
      comment: effectiveValue,
      value: effectiveValue,
      designator,
      refs,
      footprint: get(c.footprint),
      mpn: get(c.mpn),
      manufacturer: get(c.manufacturer),
      supplierPart: get(c.supplierPart).toUpperCase(),
    });
  });
  return out;
}

export function blankTsvColumns(text: string, columnNames: string[]): string {
  const rows = parseDelimited(text);
  if (rows.length === 0) return text;
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const indexes = new Set<number>();
  for (const name of columnNames) {
    const i = header.indexOf(name.toLowerCase());
    if (i >= 0) indexes.add(i);
  }
  const lines = rows.map((r, ri) =>
    r
      .map((cell, ci) => (ri > 0 && indexes.has(ci) ? "" : /["\t\r\n]/.test(cell) ? '"' + cell.replace(/"/g, '""') + '"' : cell))
      .join("\t"),
  );
  return `${lines.join("\n")}\n`;
}


