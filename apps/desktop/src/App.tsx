import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  deleteLibrary,
  getServerState,
  getSystemCheck,
  postAgentAdjust,
  postApplyAdjust,
  postBrandDict,
  postBulkDecision,
  postCompareAdjust,
  postDecision,
  postDeleteItemCache,
  postLibrary,
  postOpenSearch,
  postProjectExport,
  postQuote,
  postRunStrategy,
  postSelectCandidate,
  postSubmitVersion,
  postUi,
  postVerify,
  postWindowAction,
} from "./api";
import ChangeOrderPage from "./ChangeOrderPage";
import ChatPage from "./ChatPage";
import CommonPartsPage from "./CommonPartsPage";
import { Icon, type IconName } from "./icons";
import { LEVEL_LABEL, SNAPSHOT_DATE, initialBrandDictionary, initialCommonParts, initialItems, initialProject, passiveGroups } from "./data";
import ProjectModal from "./ProjectModal";
import ReviewPage from "./ReviewPage";
import SettingsPage from "./SettingsPage";
import VersionsPage from "./VersionsPage";
import type {
  ActivityEntry,
  AgentMessage,
  BrandDictionary,
  Candidate,
  CommonPart,
  ControlState,
  Decision,
  PickerPick,
  ProjectState,
  ReviewItem,
  ReviewRules,
  SystemCheckResult,
  View,
} from "./types";
import { activeCandidate, hasMaterialChange, isAdopted, isPassiveReviewItem, lcscTokens, matchCommonPart } from "./utils";

function projectPathLabel(root: string): string {
  const normalized = root.trim().replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || normalized || "—";
}

const NAV_ITEMS: { id: View; label: string; icon: IconName }[] = [
  { id: "review", label: "BOM表", icon: "table" },
  { id: "versions", label: "版本与差异", icon: "history" },
  { id: "change", label: "变更单", icon: "file" },
  { id: "common", label: "常用料库", icon: "book" },
  { id: "chat", label: "对话 / 任务", icon: "chat" },
  { id: "settings", label: "设置", icon: "settings" },
];


const FALLBACK_ACTIVITY: ActivityEntry[] = [
  {
    id: "local-seed",
    at: new Date().toISOString(),
    actor: "seed",
    actorName: "桌面原型",
    action: "seed",
    summary: "本地回退模式：控制 API 未连接（请用 npm run dev 启动）",
  },
];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type TauriInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
type TauriListen = (
  event: string,
  handler: (event: { payload: unknown }) => void,
) => Promise<() => void>;

interface TauriBridge {
  invoke?: TauriInvoke;
  listen?: TauriListen;
}

function tauriBridge(): TauriBridge {
  const raw: unknown = Reflect.get(window, "__TAURI__");
  if (!raw || typeof raw !== "object") return {};
  const core: unknown = Reflect.get(raw, "core");
  const event: unknown = Reflect.get(raw, "event");
  const invokeRaw: unknown = core && typeof core === "object" ? Reflect.get(core, "invoke") : undefined;
  const listenRaw: unknown = event && typeof event === "object" ? Reflect.get(event, "listen") : undefined;
  // Boundary checks: both are functions exported by Tauri's global bridge.
  const invoke = typeof invokeRaw === "function" ? (invokeRaw as TauriInvoke) : undefined;
  const listen = typeof listenRaw === "function" ? (listenRaw as TauriListen) : undefined;
  return { invoke, listen };
}

export default function App() {
  const [view, setView] = useState<View>("review");
  const [project, setProject] = useState<ProjectState>(() => structuredClone(initialProject));
  const [items, setItems] = useState<ReviewItem[]>(initialItems);
  const [library, setLibrary] = useState<CommonPart[]>(initialCommonParts);
  const [brandDict, setBrandDict] = useState<BrandDictionary>(initialBrandDictionary);
  const [selectedId, setSelectedId] = useState<string | null>("u9");
  const [boardQty, setBoardQty] = useState(100);
  const [rules, setRules] = useState<ReviewRules>({ onlyKey: true, ignorePassives: true });
  const [silentLookup, setSilentLookup] = useState(true);
  const [verifyChecks, setVerifyChecks] = useState<Record<string, boolean>>({});
  const [activity, setActivity] = useState<ActivityEntry[]>(FALLBACK_ACTIVITY);
  const [agentMessages, setAgentMessages] = useState<AgentMessage[]>([]);
  const [agentRunning, setAgentRunning] = useState(false);
  const [serverMode, setServerMode] = useState(false);
  const [systemCheck, setSystemCheck] = useState<SystemCheckResult | null>(null);
  const [systemCheckLoading, setSystemCheckLoading] = useState(false);
  const systemCheckInFlightRef = useRef<Promise<SystemCheckResult> | null>(null);
  const serverModeRef = useRef(false);
  const verifyRef = useRef(verifyChecks);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [pickerPick, setPickerPick] = useState<PickerPick | null>(null);
  const pickerContextRef = useRef<{ itemId: string; query: string } | null>(null);
  const toastTimer = useRef<number | null>(null);

  verifyRef.current = verifyChecks;

  const toast = useCallback((message: string) => {
    setToastMsg(message);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), 3200);
  }, []);

  const handleWindowAction = useCallback(
    (action: "minimize" | "toggle-max" | "close" | "drag") => {
      // Packaged desktop shell = Tauri WebView2: use its native window API.
      const tauriWindow = (
        window as unknown as {
          __TAURI__?: {
            window?: {
              getCurrentWindow?: () => {
                minimize: () => Promise<void>;
                close: () => Promise<void>;
                startDragging: () => Promise<void>;
                isMaximized: () => Promise<boolean>;
                maximize: () => Promise<void>;
                unmaximize: () => Promise<void>;
              };
            };
          };
        }
      ).__TAURI__?.window?.getCurrentWindow?.();
      if (tauriWindow) {
        const run = async () => {
          if (action === "minimize") await tauriWindow.minimize();
          else if (action === "close") await tauriWindow.close();
          else if (action === "drag") await tauriWindow.startDragging();
          else if (action === "toggle-max") {
            if (await tauriWindow.isMaximized()) await tauriWindow.unmaximize();
            else await tauriWindow.maximize();
          }
        };
        void run().catch((err: unknown) => {
          if (action !== "drag") toast(errorText(err));
        });
        return;
      }
      // Browser/dev fallback only.
      if (!serverModeRef.current) {
        if (action !== "drag") toast("桌面窗口控制仅在桌面程序中可用");
        return;
      }
      void postWindowAction(action)
        .then((result) => {
          if (!result.ok && action !== "drag" && result.message) toast(result.message);
        })
        .catch((err: unknown) => {
          if (action !== "drag") toast(errorText(err));
        });
    },
    [toast],
  );

  const applyState = useCallback((snapshot: ControlState) => {
    if (snapshot.project) setProject(snapshot.project);
    setItems(snapshot.items);
    setLibrary(snapshot.library);
    setBrandDict(snapshot.brandDict ?? initialBrandDictionary);
    setBoardQty(snapshot.boardQty);
    setView(snapshot.view);
    setSelectedId(snapshot.selectedId);
    setVerifyChecks(snapshot.verifyChecks);
    setRules(snapshot.rules ?? { onlyKey: true, ignorePassives: true });
    setSilentLookup(snapshot.silentLookup !== false);
    setActivity(snapshot.activity);
    setAgentMessages(snapshot.agentMessages ?? []);
    setAgentRunning(snapshot.agentRunning === true);
  }, []);

  const refreshSystemCheck = useCallback(
    async (silent = false): Promise<void> => {
      if (!silent) setSystemCheckLoading(true);
      try {
        let pending = systemCheckInFlightRef.current;
        if (!pending) {
          pending = getSystemCheck().finally(() => {
            systemCheckInFlightRef.current = null;
          });
          systemCheckInFlightRef.current = pending;
        }
        setSystemCheck(await pending);
      } catch (err: unknown) {
        if (!silent) toast(errorText(err));
      } finally {
        if (!silent) setSystemCheckLoading(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    if (!serverMode) return;
    void refreshSystemCheck(true);
  }, [serverMode, refreshSystemCheck]);

  // Connect to the local control API (hosted by Vite dev server / future Tauri sidecar).
  useEffect(() => {
    let cancelled = false;
    let source: EventSource | null = null;
    void (async () => {
      try {
        const initial = await getServerState();
        if (cancelled) return;
        serverModeRef.current = true;
        setServerMode(true);
        applyState(initial);
        source = new EventSource("/api/events?ui=1");
        source.onmessage = (event) => {
          try {
            applyState(JSON.parse(event.data) as ControlState);
          } catch {
            // ignore malformed SSE payload
          }
        };
      } catch {
        if (!cancelled) {
          serverModeRef.current = false;
          setServerMode(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      source?.close();
    };
  }, [applyState]);

  const runUi = useCallback(
    (patch: {
      view?: View;
      selectedId?: string | null;
      boardQty?: number;
      rules?: Partial<ReviewRules>;
      silentLookup?: boolean;
    }) => {
      if (!serverModeRef.current) return;
      void postUi(patch)
        .then(applyState)
        .catch((err: unknown) => toast(errorText(err)));
    },
    [applyState, toast],
  );

  const navigate = useCallback(
    (next: View) => {
      setView(next);
      runUi({ view: next });
    },
    [runUi],
  );

  const onSelect = useCallback(
    (id: string) => {
      setSelectedId(id);
      runUi({ selectedId: id });
    },
    [runUi],
  );

  const onBoardQtyChange = useCallback(
    (qty: number) => {
      setBoardQty(qty);
      runUi({ boardQty: qty });
    },
    [runUi],
  );

  const onRulesChange = useCallback(
    (patch: Partial<ReviewRules>) => {
      setRules((prev) => ({ ...prev, ...patch }));
      runUi({ rules: patch });
    },
    [runUi],
  );

  const onSilentLookupChange = useCallback(
    (silent: boolean) => {
      setSilentLookup(silent);
      runUi({ silentLookup: silent });
    },
    [runUi],
  );

  const saveBrandDict = useCallback(
    async (next: BrandDictionary) => {
      if (!serverModeRef.current) {
        setBrandDict(next);
        toast(`品牌来源字典已保存：国产 ${next.domestic.length} 项 / 海外 ${next.overseas.length} 项`);
        return;
      }
      try {
        const nextState = await postBrandDict(next);
        applyState(nextState);
        toast(`品牌来源字典已保存：国产 ${next.domestic.length} 项 / 海外 ${next.overseas.length} 项`);
      } catch (err: unknown) {
        toast(errorText(err));
        throw err;
      }
    },
    [applyState, toast],
  );

  const onDecision = useCallback(
    (itemId: string, decision: Decision) => {
      if (serverModeRef.current) {
        void postDecision(itemId, decision)
          .then((next) => {
            applyState(next);
          })
          .catch((err: unknown) => {
            toast(errorText(err));
          });
        return;
      }
      setItems((prev) =>
        prev.map((item) => (item.id === itemId ? { ...item, decision, needsReview: false } : item)),
      );
    },
    [applyState, toast],
  );

  const onBulkDecision = useCallback(
    async (itemIds: string[]): Promise<{ summary: string; applied: number; skipped: number }> => {
      if (!serverModeRef.current) throw new Error("控制 API 未连接：一键通过需要本机控制服务");
      try {
        const result = await postBulkDecision(itemIds, "adopted_verified");
        applyState(result.state);
        toast(result.summary);
        return result;
      } catch (err: unknown) {
        toast(errorText(err));
        throw err;
      }
    },
    [applyState, toast],
  );

  const onDeleteCache = useCallback(
    async (itemId: string): Promise<{ summary: string; deleted: number; deletedFiles: string[] }> => {
      if (!serverModeRef.current) {
        throw new Error("控制 API 未连接：删除物料缓存需要本机控制服务");
      }
      try {
        const result = await postDeleteItemCache(itemId);
        applyState(result.state);
        toast(result.summary);
        return {
          summary: result.summary,
          deleted: result.deleted,
          deletedFiles: result.deletedFiles,
        };
      } catch (err: unknown) {
        toast(errorText(err));
        throw err;
      }
    },
    [applyState, toast],
  );

  const onToggleVerify = useCallback(
    (key: string) => {
      if (serverModeRef.current) {
        const nextChecked = !(verifyRef.current[key] ?? false);
        void postVerify(key, nextChecked)
          .then(applyState)
          .catch((err: unknown) => toast(errorText(err)));
        return;
      }
      setVerifyChecks((prev) => ({ ...prev, [key]: !prev[key] }));
    },
    [applyState, toast],
  );

  const onRunStrategy = useCallback(async () => {
    if (!serverModeRef.current) {
      toast("控制 API 未连接：运行策略需要本机控制服务");
      return;
    }
    try {
      const result = await postRunStrategy();
      applyState(result.state);
      toast(result.summary);
    } catch (err: unknown) {
      toast(errorText(err));
      throw err;
    }
  }, [applyState, toast]);

  const onQuote = useCallback(async (force = false, silent?: boolean) => {
    if (!serverModeRef.current) {
      toast("控制 API 未连接：立创查价需要本机控制服务");
      throw new Error("控制 API 未连接");
    }
    try {
      const result = await postQuote(force, silent);
      applyState(result.state);
      const suffix =
        result.board.unpricedItems > 0 ? ` · ${result.board.unpricedItems} 组无 MPN/LCSC 未报价` : "";
      toast(`${result.summary}${suffix}`);
      return result;
    } catch (err: unknown) {
      toast(errorText(err));
      throw err;
    }
  }, [applyState, toast]);

  const onOpenSearch = useCallback(
    async (itemId: string, query?: string) => {
      if (!serverModeRef.current) {
        toast("控制 API 未连接：打开立创商城搜索需要本机控制服务");
        return;
      }
      try {
        const result = await postOpenSearch(itemId, query, { inApp: true });
        pickerContextRef.current = { itemId, query: result.query };
        const tauri = tauriBridge();
        if (tauri.invoke) {
          await tauri.invoke("open_lcsc_browser", { url: result.url });
          toast(`已打开软件内立创商城：搜索「${result.query}」`);
        } else {
          window.open(result.url, "_blank", "width=1220,height=860");
          toast(`已在新窗口打开立创商城搜索「${result.query}」；软件内确认填入仅桌面程序可用`);
        }
      } catch (err: unknown) {
        toast(errorText(err));
      }
    },
    [toast],
  );

  // Confirmation from the in-app LCSC popup arrives through Tauri's native event bridge.
  useEffect(() => {
    const listen = tauriBridge().listen;
    if (!listen) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen("lcsc-picker-pick", (event) => {
        const rawPayload: unknown = event.payload;
        const payload: Record<string, unknown> = {};
        if (rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)) {
          for (const [key, value] of Object.entries(rawPayload)) payload[key] = value;
        }
        const read = (key: string): string => {
          const value = payload[key];
          return typeof value === "string" ? value.trim() : "";
        };
        const context = pickerContextRef.current;
        if (!context) {
          toast("已从立创商城选料，但找不到对应的待调整物料，请重新点「立创搜索」");
          return;
        }
        const lcsc = read("lcsc").toUpperCase();
        const mpn = read("mpn");
        if (!lcsc && !mpn) {
          toast("未识别到商品型号/编号：请先点开商品详情页再确认，或用工具栏「复制型号」手动粘贴");
          return;
        }
        setPickerPick({
          itemId: context.itemId,
          lcsc: /^C[1-9]\d{0,9}$/.test(lcsc) ? lcsc : undefined,
          mpn: mpn || undefined,
          brand: read("brand") || undefined,
          package: read("package") || undefined,
          url: read("url") || undefined,
          title: read("title") || undefined,
          query: context.query,
          at: Date.now(),
        });
        toast(`已从立创商城选中 ${mpn || lcsc}，正在对比价格与参数…`);
      })
      .then((dispose) => {
        if (cancelled) dispose();
        else unlisten = dispose;
      })
      .catch((err: unknown) => toast(errorText(err)));
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [toast]);

  const onPickerPickConsumed = useCallback(() => setPickerPick(null), []);

  const onCompareAdjust = useCallback(
    async (
      itemId: string,
      payload: { lcsc?: string; mpn?: string; query?: string; manual?: Record<string, unknown>; direct?: boolean },
    ) => {
      if (!serverModeRef.current) throw new Error("控制 API 未连接：参数对比需要本机控制服务");
      try {
        return await postCompareAdjust(itemId, payload);
      } catch (err: unknown) {
        toast(errorText(err));
        throw err;
      }
    },
    [toast],
  );

  const onAgentAdjust = useCallback(
    async (itemId: string, query?: string) => {
      if (!serverModeRef.current) throw new Error("控制 API 未连接：Agent 自动调整需要本机控制服务");
      try {
        return await postAgentAdjust(itemId, query);
      } catch (err: unknown) {
        toast(errorText(err));
        throw err;
      }
    },
    [toast],
  );

  const onApplyAdjust = useCallback(
    async (itemId: string, candidate: Candidate, note?: string) => {
      if (!serverModeRef.current) throw new Error("控制 API 未连接：应用单料修改需要本机控制服务");
      try {
        const result = await postApplyAdjust(itemId, candidate, note);
        applyState(result.state);
        toast(result.summary);
        return result;
      } catch (err: unknown) {
        toast(errorText(err));
        throw err;
      }
    },
    [applyState, toast],
  );

  const onExportReport = useCallback(async () => {
    if (!serverModeRef.current) {
      const err = new Error("控制 API 未连接：导出报告需要本机控制服务");
      toast(err.message);
      throw err;
    }
    try {
      const result = await postProjectExport({ kind: "report" });
      toast(`已导出 BOM / CSV、报告和结果 JSON：${result.dir}`);
      return result;
    } catch (err: unknown) {
      toast(errorText(err));
      throw err;
    }
  }, [toast]);

  const onSubmitVersion = useCallback(
    async (payload?: { version?: string; note?: string }) => {
      if (!serverModeRef.current) throw new Error("控制 API 未连接：提交新版本需要本机控制服务");
      try {
        const result = await postSubmitVersion(payload);
        applyState(result.state);
        const artifactHint = result.artifacts?.tmpDir ? ` · 产物在 ${result.artifacts.tmpDir}` : "";
        toast(`${result.summary}${artifactHint}`);
        return result;
      } catch (err: unknown) {
        toast(errorText(err));
        throw err;
      }
    },
    [applyState, toast],
  );

  const onSelectCandidate = useCallback(
    (itemId: string, candidateId: string) => {
      if (serverModeRef.current) {
        void postSelectCandidate(itemId, candidateId)
          .then(applyState)
          .catch((err: unknown) => toast(errorText(err)));
        return;
      }
      setItems((prev) =>
        prev.map((item) => (item.id === itemId ? { ...item, selectedCandidateId: candidateId } : item)),
      );
    },
    [applyState, toast],
  );

  const onAddCommon = useCallback(
    (item: ReviewItem, cand?: Candidate) => {
      const existing = matchCommonPart(library, item, cand);
      if (existing) {
        toast(`已在常用料库：${existing.brand} ${existing.mpn}`);
        return;
      }
      const lcsc = cand ? cand.lcsc : item.origLcsc;
      const brand = cand ? cand.brand : item.origBrand;
      const mpn = cand ? cand.mpn : item.origMpn;
      const entry: CommonPart = {
        id: `cp-${(lcsc || mpn).replace(/[^a-zA-Z0-9]/g, "-").toLowerCase()}`,
        lcsc,
        brand,
        mpn,
        origin: cand ? cand.origin : item.origOrigin,
        category: item.category,
        scenarioTags: [item.fnLabel, ...(cand ? cand.levels.map((l) => LEVEL_LABEL[l]) : [])].slice(0, 4),
        specs: `${cand ? cand.package : item.origPackage} · ${item.fnLabel}`,
        package: cand ? cand.package : item.origPackage,
        rank: "可用",
        priceText: cand?.parts[0]?.price ? "见评审快照" : "—",
        stockText: cand
          ? cand.stock === 0
            ? "零库存"
            : `${cand.stock.toLocaleString("en-US")}（快照）`
          : "—",
        usedIn: `${project.name} ${project.version} · ${item.refs}`,
        note: cand ? cand.changeNote : (item.keepReason ?? ""),
      };
      if (serverModeRef.current) {
        void postLibrary(entry as unknown as Record<string, unknown>)
          .then((next) => {
            applyState(next);
            toast(`已加入常用料库：${brand} ${mpn}`);
          })
          .catch((err: unknown) => toast(errorText(err)));
        return;
      }
      setLibrary((prev) => [...prev, entry]);
      toast(`已加入常用料库：${brand} ${mpn}`);
    },
    [applyState, library, project.name, project.version, toast],
  );

  const removeCommon = useCallback(
    (id: string) => {
      const removed = library.find((cp) => cp.id === id);
      const label = removed ? `${removed.brand} ${removed.mpn}` : id;
      if (serverModeRef.current) {
        void deleteLibrary(id)
          .then((next) => {
            applyState(next);
            toast(`已移出常用料库：${label}`);
          })
          .catch((err: unknown) => toast(errorText(err)));
        return;
      }
      setLibrary((prev) => prev.filter((cp) => cp.id !== id));
      toast(`已移出常用料库：${label}`);
    },
    [applyState, library, toast],
  );

  const addCommonPart = useCallback(
    (part: CommonPart) => {
      const lcsc = part.lcsc.trim().toUpperCase();
      const existing = library.find(
        (cp) => lcsc && lcscTokens(cp.lcsc).some((code) => code === lcsc),
      );
      if (existing) {
        toast(`常用料库已有编号 ${lcsc}`);
        return;
      }
      const entry: CommonPart = {
        ...part,
        id: part.id || `cp-${(lcsc || part.mpn).replace(/[^a-zA-Z0-9]/g, "-").toLowerCase()}`,
        lcsc,
      };
      if (serverModeRef.current) {
        void postLibrary(entry as unknown as Record<string, unknown>)
          .then((next) => {
            applyState(next);
            toast(`已加入常用料库：${entry.brand} ${entry.mpn}`);
          })
          .catch((err: unknown) => toast(errorText(err)));
        return;
      }
      setLibrary((prev) => {
        if (prev.some((cp) => lcscTokens(cp.lcsc).includes(lcsc))) return prev;
        return [...prev, entry];
      });
      toast(`已加入常用料库：${entry.brand} ${entry.mpn}`);
    },
    [applyState, library, toast],
  );

  const changeCount = useMemo(
    () =>
      items.filter((item) => {
        const cand = activeCandidate(item);
        return isAdopted(item.decision) && !!cand && hasMaterialChange(item, cand);
      }).length,
    [items],
  );
  const selectedItem = useMemo(() => items.find((item) => item.id === selectedId), [items, selectedId]);
  const reviewedCount =
    project.source === "seed" || !(rules.onlyKey || rules.ignorePassives)
      ? items.length
      : items.filter((item) => !isPassiveReviewItem(item)).length;
  const navMeta: Record<View, string | null> = {
    review: `${reviewedCount} 组`,
    versions: `${project.versions.length} 个`,
    change: null,
    common: null,
    chat: "辅助",
    settings: null,
  };

  return (
    <div className="app-window">
      <header
        className="titlebar"
        onMouseDown={(event) => {
          if (event.button !== 0) return;
          if ((event.target as HTMLElement).closest(".window-controls")) return;
          if (serverModeRef.current) handleWindowAction("drag");
        }}
        onDoubleClick={(event) => {
          if ((event.target as HTMLElement).closest(".window-controls")) return;
          if (serverModeRef.current) handleWindowAction("toggle-max");
        }}
      >
        <div className="titlebar-brand">
          <strong>BOM tools</strong>
        </div>
        <div className="titlebar-spacer" />
        <div className="title-status">
          <span
            className="status-chip"
            title={serverMode ? "本机服务正常，可以导入文件、查价与导出" : "本机服务未连接（请通过桌面程序或 npm run dev 打开）"}
          >
            <span className={`status-dot ${serverMode ? "ok" : "warn"}`} />
            {serverMode ? "本机服务正常" : "本机服务未连接"}
          </span>
        </div>
        <div className="window-controls">
          <button
            title="最小化"
            onMouseDown={(event) => event.stopPropagation()}
            onClick={() => handleWindowAction("minimize")}
          >
            <Icon name="min" size={14} />
          </button>
          <button
            title="最大化 / 还原"
            onMouseDown={(event) => event.stopPropagation()}
            onClick={() => handleWindowAction("toggle-max")}
          >
            <Icon name="max" size={12} />
          </button>
          <button
            className="close"
            title="关闭"
            onMouseDown={(event) => event.stopPropagation()}
            onClick={() => handleWindowAction("close")}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </header>

      <div className="app-body">
        <aside className="sidebar">
          <div className="project-card">
            <span className="project-icon">
              <Icon name="cpu" size={16} />
            </span>
            <div className="project-card-copy">
              <strong title={project.name}>{project.name}</strong>
              <small>
                {project.versions.length} 个版本 · 当前 {project.version}
              </small>
            </div>
          </div>
          <button
            className="project-action"
            onClick={() => setProjectModalOpen(true)}
            title="导入原理图 PDF / BOM，或切换/新建项目"
          >
            <Icon name="folder" size={13} />
            <span>{project.source === "seed" ? "导入文件 / 新建项目" : "切换 / 导入文件"}</span>
          </button>

          <nav className="nav" aria-label="主导航">
            {NAV_ITEMS.map((item) => {
              const active = view === item.id;
              return (
                <button
                  key={item.id}
                  className={`nav-item${active ? " active" : ""}`}
                  onClick={() => navigate(item.id)}
                >
                  <span className="nav-icon">
                    <Icon name={item.icon} size={16} />
                  </span>
                  {item.label}
                  {item.id === "change" && changeCount > 0 ? (
                    <span className="nav-count">{changeCount}</span>
                  ) : item.id === "common" ? (
                    <span className="nav-count">{library.length}</span>
                  ) : navMeta[item.id] ? (
                    <span className="nav-meta">{navMeta[item.id]}</span>
                  ) : null}
                </button>
              );
            })}
          </nav>

          <div>
            <div className="sidebar-section-title">
              版本 <span>{project.versions.length} 个</span>
            </div>
            <div className="version-list">
              {project.versions.map((v) => {
                const active = v.name === project.version;
                return (
                  <button
                    key={v.id}
                    className={`version-item${active ? " active" : ""}`}
                    onClick={() => {
                      if (!active) {
                        navigate("versions");
                        toast(
                          project.source === "seed"
                            ? `版本 ${v.name}：在「版本与差异」查看（明细原型仅内置 RevC → RevD-CN）`
                            : `版本 ${v.name}：当前已载入 ${project.version} 的明细，「版本与差异」可查看版本记录`,
                        );
                      }
                    }}
                  >
                    <span className="dot" />
                    <span className="v-name">{v.name}</span>
                    <span className="v-meta">{active ? "当前评审" : v.status}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="sidebar-footer">
            <div className="snapshot-note">
              {project.source === "seed" ? (
                <>
                  界面原型 v0.2 · {SNAPSHOT_DATE}
                  <br />
                  数据来源：Selection.md / Sourcing-RevD.xlsx / BOM.csv
                </>
              ) : (
                <>
                  <div className="snapshot-line">
                    已导入项目 ·{" "}
                    {project.importedAt
                      ? new Date(project.importedAt).toLocaleString("zh-CN", {
                          hour12: false,
                          month: "2-digit",
                          day: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit",
                        })
                      : "刚刚"}
                  </div>
                  {project.root ? (
                    <div className="snapshot-path" title={project.root}>
                      <Icon name="folder" size={11} />
                      <span>目录：{projectPathLabel(project.root)}</span>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </aside>

        <main className="main">
          {systemCheck && !systemCheck.liveReady && view !== "settings" ? (
            <div className="setup-banner" role="status">
              <Icon name="alert" size={14} />
              <span>{systemCheck.summary}</span>
              <button className="button small" onClick={() => navigate("settings")}>
                去设置处理
              </button>
            </div>
          ) : null}
          {view === "review" ? (
            <ReviewPage
              project={project}
              items={items}
              library={library}
              boardQty={boardQty}
              rules={rules}
              onOpenProject={() => setProjectModalOpen(true)}
              onBoardQtyChange={onBoardQtyChange}
              selectedId={selectedId}
              onSelect={onSelect}
              onDecision={onDecision}
              onBulkDecision={onBulkDecision}
              onSelectCandidate={onSelectCandidate}
              onRunStrategy={onRunStrategy}
              onQuote={onQuote}
              silentLookup={silentLookup}
              systemCheck={systemCheck}
              systemCheckLoading={systemCheckLoading}
              onRefreshSystemCheck={refreshSystemCheck}
              onOpenSearch={onOpenSearch}
              onDeleteCache={onDeleteCache}
              pickerPick={pickerPick && pickerPick.itemId === selectedId ? pickerPick : null}
              onPickerPickConsumed={onPickerPickConsumed}
              onCompareAdjust={onCompareAdjust}
              onAgentAdjust={onAgentAdjust}
              onApplyAdjust={onApplyAdjust}
              onExportReport={onExportReport}
              onSubmitVersion={onSubmitVersion}
              onAddCommon={onAddCommon}
              toast={toast}
              onNav={navigate}
              verifyChecks={verifyChecks}
              onToggleVerify={onToggleVerify}
            />
          ) : null}
          {view === "versions" ? (
            <VersionsPage
              key={`${project.name}:${project.version}:${project.importedAt ?? ""}`}
              project={project}
              onOpenProject={() => setProjectModalOpen(true)}
              toast={toast}
            />
          ) : null}
          {view === "change" ? (
            <ChangeOrderPage project={project} items={items} toast={toast} />
          ) : null}
          {view === "common" ? (
            <CommonPartsPage
              library={library}
              onRemove={removeCommon}
              onAdd={addCommonPart}
              toast={toast}
            />
          ) : null}
          {view === "chat" ? (
            <ChatPage
              key={`${project.name}:${project.version}:${project.importedAt ?? ""}`}
              project={project}
              items={items}
              boardQty={boardQty}
              selectedItem={selectedItem}
              activity={activity}
              agentMessages={agentMessages}
              agentRunning={agentRunning}
              serverMode={serverMode}
              onNav={navigate}
              toast={toast}
            />
          ) : null}
          {view === "settings" ? (
            <SettingsPage
              toast={toast}
              rules={rules}
              onRulesChange={onRulesChange}
              silentLookup={silentLookup}
              onSilentLookupChange={onSilentLookupChange}
              brandDict={brandDict}
              onSaveBrandDict={saveBrandDict}
              passiveCount={project.source === "seed" ? passiveGroups.length : items.filter(isPassiveReviewItem).length}
              onOpenAgent={() => navigate("chat")}
              systemCheck={systemCheck}
              systemCheckLoading={systemCheckLoading}
              onRefreshSystemCheck={refreshSystemCheck}
            />
          ) : null}
        </main>
      </div>

      {projectModalOpen ? (
        <ProjectModal
          project={project}
          boardQty={boardQty}
          serverMode={serverMode}
          onClose={() => setProjectModalOpen(false)}
          onApply={applyState}
          toast={toast}
        />
      ) : null}

      {toastMsg ? (
        <div className="toast" role="status">
          <Icon name="info" size={14} />
          {toastMsg}
        </div>
      ) : null}
    </div>
  );
}
