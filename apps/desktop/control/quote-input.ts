import type { ReviewItem } from "../src/types";
import { buildBomLookupQuery, footprintPackageHint, inferComponentKind, isNonPurchasableBomLine } from "./component-kind";

/** Keep import, re-quote and offline evaluation on the same lookup path. */
export function quoteInput(item: ReviewItem) {
  const hints = { refs: item.refs, value: item.origValue, packageName: item.origPackage };
  const skip = item.sourceType === "bom" &&
    isNonPurchasableBomLine({ ...hints, mpn: item.origMpn, lcsc: item.origLcsc });
  // A prior quote may have filled the estimated part's identifiers. Re-run the
  // original value search on refresh rather than treating estimates as user input.
  const valueDefined = (item.sourceType === "bom" || item.sourceType === "schematic") &&
    !!item.origQuery?.trim() && !!item.origValue?.trim();
  const rawQuery = item.origQuery?.trim() || "";
  const query = valueDefined && item.sourceType === "bom" ? buildBomLookupQuery(hints) ?? rawQuery : rawQuery;
  return {
    skip,
    valueDefined,
    lookup: {
      lcsc: valueDefined ? "" : item.origLcsc,
      mpn: valueDefined ? "" : item.origMpn,
      query: query || undefined,
      expectKind: inferComponentKind(item.refs, item.origPackage, item.origValue ?? ""),
      packageHint: footprintPackageHint(item.origPackage),
      footprint: item.origPackage,
      estimateQuery: item.sourceType === "bom" && item.origMpn && !item.origLcsc ? buildBomLookupQuery(hints) : undefined,
      valueHint: item.origValue,
    },
  };
}
