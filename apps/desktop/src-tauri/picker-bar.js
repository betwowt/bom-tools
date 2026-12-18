/*
 * Injected into the Tauri WebView2 LCSC popup window.
 * Adds a bottom toolbar: search, parse current product, copy, and confirm back to the review desk.
 * Confirmation is sent through an intercepted https://lcsc-review-desktop.invalid/pick?... navigation
 * (see src/main.rs on_navigation) so the remote LCSC page never gets Tauri IPC access.
 */
(function () {
  if (window.top !== window) return;
  const PICKER_HOST = "lcsc-review-desktop.invalid";

  let host = null;
  let shadow = null;
  let els = null;
  let lastUrl = "";
  let flashText = "";
  let flashUntil = 0;
  let nextDataUrl = "";
  let nextDataText = "";

  function nextScriptText() {
    if (nextDataUrl !== location.href) {
      nextDataUrl = location.href;
      const node = document.querySelector("#__NEXT_DATA__");
      nextDataText = (node && node.textContent) || "";
    }
    return nextDataText;
  }

  function readDetailField(label) {
    const dts = document.querySelectorAll("dt");
    for (let i = 0; i < dts.length; i += 1) {
      const dt = dts[i];
      const key = (dt.textContent || "").trim();
      if (!key.includes(label)) continue;
      const dd = dt.nextElementSibling;
      if (!dd) continue;
      const value = (dd.getAttribute("title") || dd.textContent || "").trim();
      if (value) return value;
    }
    return "";
  }

  function getPageInfo() {
    let lcsc = readDetailField("商品编号");
    if (!/^C\d{4,}$/i.test(lcsc)) lcsc = "";
    let mpn = readDetailField("型号");
    let brand = readDetailField("品牌");
    let packageName = readDetailField("封装");

    const isItemPage = /(^|\.)item\.szlcsc\.com$/i.test(location.hostname);
    if (isItemPage && (!lcsc || !mpn || !brand || !packageName)) {
      const text = nextScriptText();
      if (text) {
        if (!lcsc) {
          const m = text.match(/"productCode"\s*:\s*"(C\d{4,})"/i);
          if (m) lcsc = m[1];
        }
        if (!mpn) {
          const m = text.match(/"productModel"\s*:\s*"([^"]+)"/);
          if (m) mpn = m[1].trim();
        }
        if (!brand) {
          const m = text.match(/"productGradePlateName"\s*:\s*"([^"]+)"/);
          if (m) brand = m[1].trim();
        }
        if (!packageName) {
          const m = text.match(/"encapsulationModel"\s*:\s*"([^"]+)"/);
          if (m) packageName = m[1].trim();
        }
      }
    }

    const hasProduct = isItemPage && Boolean(lcsc || mpn);
    return { lcsc, mpn, brand, packageName, hasProduct };
  }

  function sendToHost(action, data) {
    const url = new URL("https://" + PICKER_HOST + "/" + action);
    Object.keys(data || {}).forEach(function (key) {
      url.searchParams.set(key, String(data[key] == null ? "" : data[key]));
    });
    window.location.href = url.toString();
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_err) {
      // fall through to the legacy textarea copy
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      (document.body || document.documentElement).appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (_err) {
      return false;
    }
  }

  function setFlash(message) {
    flashText = message;
    flashUntil = Date.now() + 2800;
    render();
  }

  function initialQuery() {
    try {
      return new URL(location.href).searchParams.get("k") || "";
    } catch (_err) {
      return "";
    }
  }

  function ensureBar() {
    if (!document.body) return;
    if (!host) {
      host = document.createElement("div");
      host.id = "lcsc-desk-picker-host";
      host.style.cssText =
        "all:initial;position:fixed;left:0;right:0;bottom:0;height:56px;z-index:2147483647;display:block;pointer-events:auto;";
      shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML =
        "<style>" +
        ":host{all:initial;font-family:'Microsoft YaHei','Segoe UI',sans-serif;font-size:13px;line-height:1.3;color:#1f2937}" +
        ".bar{height:56px;box-sizing:border-box;display:flex;align-items:center;gap:7px;padding:0 12px;background:#ffffff;border-top:1px solid #d7dee8;box-shadow:0 -4px 18px rgba(15,23,42,.14)}" +
        ".bar *{box-sizing:border-box;font-family:inherit;font-size:13px}" +
        "button{height:34px;border:1px solid #cbd5e1;background:#ffffff;color:#334155;border-radius:7px;padding:0 10px;cursor:pointer;white-space:nowrap;font-weight:500}" +
        "button:hover:not(:disabled){background:#f1f5f9;border-color:#94a3b8}" +
        "button:disabled{opacity:.55;cursor:not-allowed}" +
        "button.primary{background:#2563eb;border-color:#2563eb;color:#ffffff;font-weight:600}" +
        "button.primary:hover:not(:disabled){background:#1d4ed8;border-color:#1d4ed8}" +
        "button.nav{width:32px;padding:0;font-size:17px;line-height:1}" +
        "input.search{height:34px;flex:0 1 250px;min-width:130px;border:1px solid #cbd5e1;border-radius:7px;padding:0 10px;color:#0f172a;background:#ffffff;outline:none}" +
        "input.search:focus{border-color:#2563eb;box-shadow:0 0 0 2px rgba(37,99,235,.16)}" +
        ".status{flex:1 1 160px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#64748b}" +
        ".badge{display:inline-block;padding:2px 7px;border-radius:999px;background:#eff6ff;color:#1d4ed8;font-size:11px;font-weight:600;margin-right:6px}" +
        "</style>" +
        '<div class="bar" role="region" aria-label="立创商城选料工具栏">' +
        '<button class="nav" data-nav="back" title="后退" aria-label="后退">‹</button>' +
        '<button class="nav" data-nav="forward" title="前进" aria-label="前进">›</button>' +
        '<button class="nav" data-nav="reload" title="刷新" aria-label="刷新">↻</button>' +
        '<input class="search" data-q placeholder="在立创商城搜索型号 / 关键词" aria-label="在立创商城搜索型号或关键词" />' +
        '<button data-act="search">搜索</button>' +
        '<span class="status" data-status aria-live="polite"></span>' +
        '<button data-act="copy" title="优先复制当前商品型号；不是商品页时复制页面链接">复制型号</button>' +
        '<button class="primary" data-act="pick" title="把当前商品详情页的型号和立创编号填回评审台做价格/参数对比">确认填入评审台</button>' +
        "</div>";
      els = {
        input: shadow.querySelector("[data-q]"),
        status: shadow.querySelector("[data-status]"),
        copy: shadow.querySelector('[data-act="copy"]'),
        pick: shadow.querySelector('[data-act="pick"]'),
      };

      shadow.querySelector('[data-nav="back"]').addEventListener("click", function () {
        history.back();
      });
      shadow.querySelector('[data-nav="forward"]').addEventListener("click", function () {
        history.forward();
      });
      shadow.querySelector('[data-nav="reload"]').addEventListener("click", function () {
        location.reload();
      });

      function runSearch() {
        const q = els.input.value.trim();
        if (!q) {
          els.input.focus();
          return;
        }
        window.location.href = "https://so.szlcsc.com/global.html?k=" + encodeURIComponent(q);
      }

      shadow.querySelector('[data-act="search"]').addEventListener("click", runSearch);
      els.input.addEventListener("keydown", function (event) {
        if (event.key === "Enter") {
          event.preventDefault();
          runSearch();
        }
      });

      els.copy.addEventListener("click", function () {
        const info = getPageInfo();
        const text = info.hasProduct ? info.mpn || info.lcsc : location.href;
        void copyText(text).then(function (ok) {
          if (!ok) {
            setFlash("复制失败，请手动选中： " + text);
            return;
          }
          setFlash(
            info.hasProduct
              ? "已复制：" + (info.mpn || info.lcsc)
              : "已复制当前页面链接",
          );
        });
      });

      els.pick.addEventListener("click", function () {
        const info = getPageInfo();
        if (!info.hasProduct || (!info.lcsc && !info.mpn)) {
          setFlash("请先点开一个商品详情页，再点「确认填入评审台」");
          return;
        }
        setFlash("正在把 " + (info.mpn || info.lcsc) + " 填入评审台…");
        sendToHost("pick", {
          lcsc: info.lcsc,
          mpn: info.mpn,
          brand: info.brand,
          package: info.packageName,
          url: location.href,
          title: document.title,
          query: els.input.value.trim(),
        });
      });

      els.input.value = initialQuery();
      lastUrl = location.href;
    }
    if (!host.isConnected) document.body.appendChild(host);
  }

  function render() {
    if (!els) return;
    const info = getPageInfo();
    els.pick.disabled = !info.hasProduct;
    els.pick.textContent = info.hasProduct ? "确认填入评审台" : "先打开商品详情页";
    els.copy.textContent = info.mpn ? "复制型号" : info.lcsc ? "复制编号" : "复制链接";

    if (flashText && Date.now() < flashUntil) {
      els.status.textContent = flashText;
      return;
    }
    flashText = "";
    if (info.hasProduct) {
      els.status.innerHTML = "";
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = info.lcsc || "LCSC";
      els.status.appendChild(badge);
      els.status.appendChild(document.createTextNode([info.brand, info.mpn, info.packageName].filter(Boolean).join(" · ")));
    } else {
      els.status.textContent = "搜索并点开一个商品，再点右侧「确认填入评审台」";
    }
  }

  function sync() {
    ensureBar();
    if (!els) return;
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      try {
        const k = new URL(location.href).searchParams.get("k");
        if (shadow.activeElement !== els.input && k != null) els.input.value = k;
      } catch (_err) {
        // ignore malformed URLs
      }
    }
    render();
  }

  // Keep LCSC product links inside this popup instead of spawning external/new WebView2 windows.
  try {
    const origOpen = window.open;
    window.open = function (url, target, features) {
      try {
        const raw = String(url || "");
        if (/^https?:\/\//i.test(raw)) {
          const parsed = new URL(raw, location.href);
          if (/(^|\.)(szlcsc\.com|lcsc\.com)$/i.test(parsed.hostname)) {
            window.location.href = parsed.href;
            return window;
          }
        }
      } catch (_err) {
        // fall through to original window.open
      }
      return origOpen.call(window, url, target, features);
    };
  } catch (_err) {
    // ignore if window.open is not writable
  }

  document.addEventListener(
    "click",
    function (event) {
      const target = event.target;
      const anchor = target && target.closest ? target.closest("a[href]") : null;
      if (!anchor) return;
      try {
        const href = anchor.getAttribute("href") || "";
        if (!href || href.startsWith("javascript:")) return;
        const parsed = new URL(anchor.href, location.href);
        if (!/(^|\.)(szlcsc\.com|lcsc\.com)$/i.test(parsed.hostname)) return;
        const linkTarget = (anchor.getAttribute("target") || "").toLowerCase();
        if (linkTarget === "_blank" || event.ctrlKey || event.metaKey) {
          event.preventDefault();
          event.stopPropagation();
          window.location.href = parsed.href;
        }
      } catch (_err) {
        // ignore malformed links
      }
    },
    true,
  );

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", sync);
  } else {
    sync();
  }
  setInterval(sync, 700);
})();
