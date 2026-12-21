import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { catalogRow, type CatalogSearch, type LookupPart } from "../apps/desktop/control/lcsc-lookup";

// Keep the two sources separate. A search made with a supplier code from
// the BOM must never make that product available to the PDF-only test.
export function recordings(root: string) {
  const checksum = createHash("sha256");
  function read(dirs: string[]): CatalogSearch {
    const searches = new Map<string, LookupPart[]>();
    const details = new Map<string, LookupPart>();
    for (const dir of dirs) {
      const folder = path.join(root,dir,"cache");
      for (const file of fs.readdirSync(folder).sort()) {
        if (!/^(search|detail)-.*\.json$/.test(file)) continue;
        const bytes = fs.readFileSync(path.join(folder,file));
        checksum.update(dir + "/" + file).update(bytes);
        const {url,data} = JSON.parse(bytes.toString("utf8"));
        if (file.startsWith("detail-")) {
          const part = catalogRow(data);
          if (part?.code) details.set(part.code, part);
        } else {
          const params = new URL(url).searchParams;
          const key = [params.get("k"),params.get("page") || 1].join("\t");
          searches.set(key, data.rows.map(catalogRow).filter(Boolean));
        }
      }
    }
    return {
      async search(q, limit, _silent, page = 1) {
        return (searches.get([q,page].join("\t")) || []).slice(0,limit);
      },
      async detail(code,_silent) {
        return details.get(code) ?? searches.get(code + "\t1")?.find(p => p.code === code) ?? null;
      },
    };
  }
  const bom = read(["live","retry"]);
  const pdf = read(["retry-pdf"]);
  return { bom, pdf, hash:checksum.digest("hex") };
}
