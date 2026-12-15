// Fill Audit front end: vanilla JS, no build step. Every value from the API is inserted as text.
(() => {
  const $ = (id) => document.getElementById(id);
  const form = $("form");
  const walletInput = $("wallet");
  const statusEl = $("status");
  const reportEl = $("report");
  let phantomWallet = null; // set when the address came from Phantom: the share text then says "my"

  // ---------- formatting ----------
  const usd = (n, d = 2) =>
    n == null ? "–" : (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const bps = (n) => (n == null ? "–" : (n > 0 ? "+" : "") + Math.round(n).toLocaleString("en-US") + " bps");
  const amt = (n) =>
    n == null ? "–" : n >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 0 }) : n.toLocaleString("en-US", { maximumSignificantDigits: 5 });
  // Small prices with a subscript count of zeros: 0.0001437 -> 0.0₃1437
  const SUB = "₀₁₂₃₄₅₆₇₈₉";
  function price(n) {
    if (n == null || !isFinite(n)) return "–";
    if (n >= 1) return "$" + n.toLocaleString("en-US", { maximumSignificantDigits: 6 });
    const s = n.toPrecision(5);
    const m = /^0\.(0+)(\d+)$/.exec(Number(s).toFixed(20).replace(/0+$/, ""));
    if (!m || m[1].length < 3) return "$" + Number(s).toString();
    const z = String(m[1].length).split("").map((d) => SUB[d]).join("");
    return "$0.0" + z + m[2].slice(0, 5);
  }
  const time = (t) => {
    const d = new Date(t * 1000);
    return d.toISOString().slice(5, 16).replace("T", " ");
  };
  const el = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") e.className = v;
      else if (k === "title") e.title = v;
      else e.setAttribute(k, v);
    }
    for (const k of kids) if (k != null) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return e;
  };
  const sign = (n) => (n > 0 ? "pos" : n < 0 ? "neg" : "");

  // ---------- status ----------
  function showStatus(text, isErr) {
    statusEl.hidden = false;
    statusEl.className = "status" + (isErr ? " err" : "");
    statusEl.textContent = text;
  }

  // ---------- Phantom (read-only: we only read the public key) ----------
  $("phantom").addEventListener("click", async () => {
    const provider = window.phantom?.solana || (window.solana?.isPhantom ? window.solana : null);
    if (!provider) {
      window.open("https://phantom.app/", "_blank", "noopener");
      return;
    }
    try {
      const res = await provider.connect();
      walletInput.value = res.publicKey.toString();
      phantomWallet = walletInput.value;
      run(walletInput.value);
    } catch (e) {
      showStatus("Phantom connection was cancelled.", true);
    }
  });

  document.querySelectorAll("[data-wallet]").forEach((a) =>
    a.addEventListener("click", (e) => {
      e.preventDefault();
      walletInput.value = a.dataset.wallet;
      run(a.dataset.wallet);
    }),
  );

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const w = walletInput.value.trim();
    if (w) run(w);
  });

  let busy = false;
  async function run(wallet) {
    if (busy) return;
    busy = true;
    $("go").disabled = true;
    reportEl.hidden = true;
    const limit = $("limit").value;
    history.replaceState(null, "", `/?wallet=${encodeURIComponent(wallet)}&limit=${limit}`);
    const started = Date.now();
    const secs = () => Math.round((Date.now() - started) / 1000);
    let stageText = "Reading recent transactions from Solana…";
    showStatus(stageText);
    const timer = setInterval(() => showStatus(`${stageText} ${secs()} s`), 1000);
    try {
      const res = await fetch(`/api/audit?wallet=${encodeURIComponent(wallet)}&limit=${limit}&stream=1`);
      const type = res.headers.get("content-type") || "";
      let data = null;
      if (res.ok && type.includes("ndjson") && res.body) {
        // Streamed: progress lines, then one report or error line.
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (value) buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.type === "progress") {
              stageText = progressText(msg);
              showStatus(`${stageText} ${secs()} s`);
            } else if (msg.type === "report") data = msg.report;
            else if (msg.type === "error") throw new Error(msg.error);
          }
          if (done) break;
        }
        if (!data) throw new Error("the connection closed before the report arrived");
      } else {
        data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        if (res.status === 429 && data.error) {
          showStatus(data.error, true);
          return;
        }
        if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
      }
      statusEl.hidden = true;
      render(data, false);
    } catch (e) {
      showStatus("Audit failed: " + e.message, true);
    } finally {
      clearInterval(timer);
      busy = false;
      $("go").disabled = false;
    }
  }

  function progressText(p) {
    if (p.stage === "signatures") return "Reading recent transactions from Solana…";
    if (p.stage === "transactions") return `Reading transactions from Solana: ${p.done}/${p.total}…`;
    if (p.stage === "pools" || p.stage === "candles")
      return `Fetching pools and 1-minute candles from CoinGecko: ${p.done}/${p.total} requests…`;
    return "Comparing fills with the market…";
  }

  async function loadSample() {
    const data = window.__FILL_AUDIT_SAMPLE__ || (await (await fetch("/sample-report.json")).json());
    walletInput.value = data.wallet;
    render(data, true);
  }

  // ---------- render ----------
  function render(r, isSample) {
    reportEl.hidden = false;
    const banner = $("sampleBanner");
    banner.hidden = !isSample;
    if (isSample) {
      banner.textContent = `Recorded sample: a real audit of this wallet, generated ${r.generatedAt.slice(0, 16).replace("T", " ")} UTC from live Solana and CoinGecko data. Press Audit to run it live.`;
    }

    const t = r.totals;
    const h = $("headline");
    h.textContent = "";
    if (t.priced === 0) {
      h.append(`No swap could be priced in the last ${r.scanned} transactions.`);
    } else if (t.costUsd >= 0) {
      h.append("You paid ", el("span", { class: "num" }, usd(t.costUsd)), ` in hidden slippage on ${t.priced - t.outliers} swaps`);
    } else {
      h.append("Your fills beat the market by ", el("span", { class: "num good" }, usd(-t.costUsd)), ` on ${t.priced - t.outliers} swaps`);
    }
    $("subline").textContent =
      `${r.scanned} transactions scanned · ${t.swaps} swaps found · ${t.priced} priced` +
      (t.notPriced ? ` · ${t.notPriced} not priced (no market candle)` : "") +
      (t.outliers ? ` · ${t.outliers} left out as likely pricing gaps` : "") +
      ` · network fees ${t.networkFeesSol.toFixed(4)} SOL (not included)` +
      (r.cache && r.cache.hit ? ` · same audit from ${r.cache.ageSec} s ago (kept 5 min)` : "");

    $("kNotional").textContent = usd(t.notionalUsd, 0);
    $("kBps").textContent = bps(t.avgBps);
    $("kBps").className = "v num " + sign(t.avgBps);
    if (t.split.swaps > 0) {
      $("kOutside").textContent = usd(t.split.outsidePoolUsd);
      $("kInside").textContent = usd(t.split.inPoolUsd);
      $("kOutsideSub").textContent = `protocol, creator, bot fees, tips · ${t.split.swaps} single-pool swaps`;
    } else {
      $("kOutside").textContent = "–";
      $("kInside").textContent = "–";
      $("kOutsideSub").textContent = "only measurable on single-pool SOL swaps";
    }

    renderTips(r);
    renderShare(r);
    renderChart(r);
    renderGroups(r);
    renderSwaps(r);

    const m = $("method");
    m.textContent = "";
    for (const line of r.method) m.append(el("li", {}, line));
    $("skippedSummary").textContent = `${r.skipped.length} transactions were not swaps or could not be read`;
    const sk = $("skipped");
    sk.textContent = "";
    for (const s of r.skipped) sk.append(el("li", {}, el("a", { href: `https://solscan.io/tx/${s.signature}`, target: "_blank", rel: "noopener" }, s.signature.slice(0, 12) + "…"), " ", s.reason));
    $("sourceNote").textContent = `Market data: ${r.source}. Requests used: ${r.usage.rpcCalls} Solana RPC, ${r.usage.coingeckoCalls} CoinGecko (cached answers not counted).`;
  }

  function renderTips(r) {
    const box = $("tips");
    box.textContent = "";
    const tips = r.tips || [];
    $("tipsPanel").hidden = tips.length === 0;
    for (const tip of tips) box.append(el("li", { class: "tip-" + tip.kind }, el("b", {}, tip.title), el("span", {}, tip.text)));
  }

  // ---------- share ----------
  function shareText(r) {
    const t = r.totals;
    const n = t.priced - t.outliers;
    const who = phantomWallet && phantomWallet === r.wallet ? "My" : "This wallet's";
    const swaps = `${who} last ${n} Solana swap${n === 1 ? "" : "s"}`;
    if (n <= 0) return null;
    const head =
      t.costUsd >= 0
        ? `${swaps} ${who === "My" ? "cost me" : "cost"} ${usd(t.costUsd)} in hidden slippage (${bps(t.avgBps)}).`
        : `${swaps} beat the market by ${usd(-t.costUsd)} (${bps(t.avgBps)}).`;
    return head;
  }
  function renderShare(r) {
    const url = `${location.origin}/?wallet=${encodeURIComponent(r.wallet)}&limit=${r.scanned > 25 ? 50 : 25}`;
    const head = shareText(r);
    const x = $("shareX");
    x.hidden = !head;
    if (head) {
      const text = `${head} Check yours:`;
      x.href = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}&via=coingecko_api`;
    }
    const copy = $("copyLink");
    copy.textContent = "Copy link";
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(url);
        copy.textContent = "Link copied";
      } catch {
        prompt("Copy this link", url);
      }
    };
  }

  function renderGroups(r) {
    const tok = $("byToken");
    tok.textContent = "";
    tok.append(el("tr", {}, el("th", {}, "Token"), el("th", { class: "r" }, "Swaps"), el("th", { class: "r" }, "Volume"), el("th", { class: "r" }, "Avg"), el("th", { class: "r" }, "Cost")));
    for (const g of r.byToken)
      tok.append(el("tr", {}, el("td", {}, g.symbol), el("td", { class: "r" }, g.swaps), el("td", { class: "r" }, usd(g.notionalUsd, 0)), el("td", { class: "r " + sign(g.avgBps) }, bps(g.avgBps)), el("td", { class: "r " + sign(g.costUsd) }, usd(g.costUsd))));
    const ven = $("byVenue");
    ven.textContent = "";
    ven.append(el("tr", {}, el("th", {}, "Route"), el("th", { class: "r" }, "Swaps"), el("th", { class: "r" }, "Volume"), el("th", { class: "r" }, "Avg"), el("th", { class: "r" }, "Cost")));
    for (const g of r.byVenue)
      ven.append(el("tr", {}, el("td", {}, g.venue), el("td", { class: "r" }, g.swaps), el("td", { class: "r" }, usd(g.notionalUsd, 0)), el("td", { class: "r " + sign(g.avgBps) }, bps(g.avgBps)), el("td", { class: "r " + sign(g.costUsd) }, usd(g.costUsd))));
  }

  function bandCell(s) {
    if (!s.band || s.fillPrice == null) return el("span", { class: "muted" }, s.vsBand === "no-candle" ? "no trade that minute" : "–");
    const lo = Math.min(s.band.low, s.fillPrice, s.marketPrice);
    const hi = Math.max(s.band.high, s.fillPrice, s.marketPrice);
    const pos = (x) => (hi === lo ? 50 : ((x - lo) / (hi - lo)) * 100);
    const out = s.vsBand !== "inside";
    const b = el("span", {
      class: "band" + (out ? " out" : ""),
      title: `Minute range ${price(s.band.low)} – ${price(s.band.high)}\nFill ${price(s.fillPrice)} (white)\nMarket ${price(s.marketPrice)} (gold)\n${s.vsBand.replace(/-/g, " ")}`,
    });
    const range = el("i", {});
    range.style.cssText = `left:${pos(s.band.low)}%;width:${Math.max(2, pos(s.band.high) - pos(s.band.low))}%;top:0;height:8px;background:#2c3a4d`;
    const m = el("i", { class: "m" });
    m.style.left = `calc(${pos(s.marketPrice)}% - 1px)`;
    const f = el("i", { class: "f" });
    f.style.left = `calc(${pos(s.fillPrice)}% - 1px)`;
    b.append(range, m, f);
    return b;
  }

  function renderSwaps(r) {
    const tb = $("swaps");
    tb.textContent = "";
    const worst = new Set(r.worst.slice(0, 3));
    tb.append(
      el(
        "tr",
        {},
        ...["Time (UTC)", "Side", "Token", "Amount", "Fill", "Market", "Minute range", "Slippage", "Cost", "Outside pool", "Route", "Confidence", "Tx"].map((h, i) =>
          el("th", { class: [3, 4, 5, 7, 8, 9].includes(i) ? "r" : "" }, h),
        ),
      ),
    );
    for (const s of r.swaps) {
      const tokenAmount = s.side === "sell" ? s.gave.amount : s.got.amount;
      const tokenLabel = s.side === "swap" ? `${s.gave.symbol} → ${s.got.symbol}` : s.token.symbol;
      const conf = s.priced
        ? el("span", { class: "conf " + s.confidence, title: s.notes.join("\n") || "fresh candle, liquid pool" }, s.confidence + (s.notes.length ? " ⓘ" : ""))
        : el("span", { class: "conf low", title: s.reason || "" }, "not priced ⓘ");
      tb.append(
        el(
          "tr",
          { class: worst.has(s.signature) ? "worst" : "" },
          el("td", { class: "num" }, time(s.time)),
          el("td", {}, el("span", { class: "side " + s.side }, s.side)),
          el("td", { title: s.token.mint }, tokenLabel),
          el("td", { class: "r" }, s.side === "swap" ? amt(s.gave.amount) + " " + s.gave.symbol : amt(tokenAmount)),
          el("td", { class: "r" }, price(s.fillPrice)),
          el("td", { class: "r", title: s.reference ? `close of the ${time(s.reference.candleTime)} candle, ${s.reference.ageSec}s before the swap` : "" }, price(s.marketPrice)),
          el("td", {}, s.priced ? bandCell(s) : ""),
          el("td", { class: "r " + sign(s.bps) }, s.priced ? bps(s.bps) : "–"),
          el("td", { class: "r " + sign(s.costUsd) }, s.priced ? usd(s.costUsd) : "–"),
          el("td", { class: "r", title: s.poolFillPrice ? `pool alone filled at ${price(s.poolFillPrice)}` : "route not a single pool" }, s.outsidePoolUsd == null ? "–" : usd(s.outsidePoolUsd)),
          el("td", { class: "muted" }, s.venue),
          el("td", {}, conf),
          el("td", {}, el("a", { href: `https://solscan.io/tx/${s.signature}`, target: "_blank", rel: "noopener" }, s.signature.slice(0, 6) + "…")),
        ),
      );
    }
    $("countNote").textContent = `${r.swaps.length} swaps · worst 3 highlighted`;
  }

  function renderChart(r) {
    const box = $("chart");
    box.textContent = "";
    const xs = r.swaps.filter((s) => s.priced && !s.outlier).sort((a, b) => a.time - b.time);
    if (!xs.length) return;
    const W = 1000, H = 190, padL = 50, padB = 22, padT = 10;
    const maxAbs = Math.max(50, ...xs.map((s) => Math.abs(s.bps)));
    const y0 = padT + (H - padT - padB) / 2;
    const scale = (H - padT - padB) / 2 / maxAbs;
    const bw = Math.max(3, Math.min(40, (W - padL - 10) / xs.length - 4));
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("preserveAspectRatio", "none");
    const add = (tag, attrs, text) => {
      const n = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      if (text != null) n.textContent = text;
      svg.append(n);
      return n;
    };
    for (const v of [maxAbs, maxAbs / 2, 0, -maxAbs / 2, -maxAbs]) {
      const y = y0 - v * scale;
      add("line", { x1: padL, x2: W, y1: y, y2: y, stroke: v === 0 ? "#3a4656" : "#1f2733", "stroke-width": 1 });
      add("text", { x: padL - 6, y: y + 3, "text-anchor": "end" }, Math.round(v));
    }
    add("text", { x: 4, y: padT + 8 }, "bps");
    xs.forEach((s, i) => {
      const x = padL + 6 + i * ((W - padL - 10) / xs.length);
      const h = Math.abs(s.bps) * scale;
      const rect = add("rect", { x, y: s.bps >= 0 ? y0 - h : y0, width: bw, height: Math.max(1, h), fill: s.bps >= 0 ? "#ff5d6c" : "#31d0a0", rx: 1 });
      const tt = document.createElementNS(ns, "title");
      tt.textContent = `${time(s.time)} ${s.side} ${s.token.symbol}: ${bps(s.bps)}, ${usd(s.costUsd)}`;
      rect.append(tt);
    });
    add("text", { x: padL, y: H - 6 }, time(xs[0].time));
    add("text", { x: W - 4, y: H - 6, "text-anchor": "end" }, time(xs[xs.length - 1].time));
    box.append(svg);
  }

  // ---------- start ----------
  const q = new URLSearchParams(location.search);
  if (q.get("limit")) $("limit").value = q.get("limit") === "50" ? "50" : "25";
  if (q.get("sample")) loadSample();
  else if (q.get("wallet")) {
    walletInput.value = q.get("wallet");
    run(q.get("wallet"));
  }
})();
