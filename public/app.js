// Fill Audit front end: vanilla JS, no build step. Every value from the API is inserted as text.
(() => {
  const $ = (id) => document.getElementById(id);
  const form = $("form");
  const walletInput = $("wallet");
  const statusEl = $("status");
  const reportEl = $("report");
  // One audit scans the wallet's last 25 transactions (the Worker clamps anything larger to 25).
  const AUDIT_LIMIT = 25;
  // Reasons the Worker gives when an audit ran out of its request budget (src/audit.ts).
  const NOT_PRICED_BUDGET = "not priced (request budget)";
  const NOT_READ_BUDGET = "not read (request budget)";
  let phantomWallet = null; // set when the address came from Phantom: the share text then says "my"

  // ---------- formatting ----------
  const usd = (n, d = 2) =>
    n == null ? "–" : (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  // The headline cost as a share of the volume it was measured on: ", 3.91% of the $2,029 traded".
  const sharePct = (t) => (t.notionalUsd > 0 ? `, ${(Math.abs(t.costUsd) / t.notionalUsd * 100).toFixed(2)}% of the ${usd(t.notionalUsd, 0)} traded` : "");
  // Slippage is computed in basis points (1 bps = 0.01%) and shown as a percentage of the trade.
  const bps = (n) => (n == null ? "–" : (n > 0 ? "+" : "") + (n / 100).toFixed(2) + "%");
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
    const limit = AUDIT_LIMIT;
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

  // Why swaps have no price, counted from each row's own reason: out of request budget is not "no market data".
  function notPricedText(r) {
    const rows = r.swaps.filter((s) => !s.priced);
    if (!rows.length) return "";
    const budget = rows.filter((s) => s.reason === NOT_PRICED_BUDGET).length;
    const market = rows.length - budget;
    return (
      (market ? ` · ${market} not priced (no market price; the reason is on each row)` : "") +
      (budget ? ` · ${budget} not priced (this audit's request budget was used up; not a market fact)` : "")
    );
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
      h.append("You paid ", el("span", { class: "num" }, usd(t.costUsd)), ` in hidden slippage on ${t.priced - t.outliers} swaps` + sharePct(t));
    } else {
      h.append("Your fills beat the market by ", el("span", { class: "num good" }, usd(-t.costUsd)), ` on ${t.priced - t.outliers} swaps` + sharePct(t));
    }
    // Transactions the audit could not read for lack of requests: said up front, not only in the list below.
    const notRead = r.skipped.filter((s) => s.reason === NOT_READ_BUDGET).length;
    $("subline").textContent =
      `${r.scanned} transactions scanned` +
      (notRead ? ` · ${notRead} of them not read (this audit's request budget was used up)` : "") +
      ` · ${t.swaps} swaps found · ${t.priced} priced` +
      notPricedText(r) +
      (t.outliers ? ` · ${t.outliers} left out as likely pricing gaps` : "") +
      ` · network fees ${t.networkFeesSol.toFixed(4)} SOL (not included)` +
      (r.cache && r.cache.hit ? ` · same audit from ${r.cache.ageSec} s ago (kept up to 5 min by the server that answered)` : "");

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
    const url = `${location.origin}/?wallet=${encodeURIComponent(r.wallet)}&limit=${AUDIT_LIMIT}`;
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
    tok.append(el("tr", {}, el("th", {}, "Token"), el("th", { class: "r" }, "Swaps"), el("th", { class: "r" }, "Volume"), el("th", { class: "r" }, "Avg"), el("th", { class: "r" }, "Cost"), el("th", {}, "Exit now")));
    for (const g of r.byToken) {
      const check = el("a", { href: `/?exit=${encodeURIComponent(g.mint)}&usd=200` }, "check");
      check.addEventListener("click", (e) => {
        e.preventDefault();
        window.fillAuditExit(g.mint);
      });
      tok.append(el("tr", {}, el("td", {}, g.symbol), el("td", { class: "r" }, g.swaps), el("td", { class: "r" }, usd(g.notionalUsd, 0)), el("td", { class: "r " + sign(g.avgBps) }, bps(g.avgBps)), el("td", { class: "r " + sign(g.costUsd) }, usd(g.costUsd)), el("td", {}, check)));
    }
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
      add("text", { x: padL - 6, y: y + 3, "text-anchor": "end" }, (v / 100).toFixed(1));
    }
    add("text", { x: 4, y: padT + 8 }, "%");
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

  // ---------- exit check (before you buy) ----------
  const pct = (n, d = 2) => (n == null ? "–" : n.toFixed(d) + "%");
  // Whole dollars without cents, anything else with them ($2.50, not $3).
  const sizeLabel = (n) => usd(n, Number.isInteger(n) ? 0 : 2);
  // The usd value of a link: plain digits with at most two decimals, 1 to 25,000 (as the Worker accepts); else $200.
  function sizeFromUrl(raw) {
    const n = /^\d{1,5}(\.\d{1,2})?$/.test(raw || "") ? Number(raw) : NaN;
    return n >= 1 && n <= 25000 ? n : 200;
  }
  const exitStatus = $("exitStatus");
  const exitReport = $("exitReport");
  function exitStatusShow(text, isErr) {
    exitStatus.hidden = !text;
    exitStatus.textContent = text || "";
    exitStatus.className = "status" + (isErr ? " err" : "");
  }
  async function runExit(mint, usdSize) {
    $("exitMint").value = mint;
    // A size from a link that is not one of the listed sizes becomes an option, so the form shows what was checked.
    const sizes = $("exitUsd");
    if (![...sizes.options].some((o) => o.value === String(usdSize))) sizes.append(el("option", { value: String(usdSize) }, sizeLabel(usdSize)));
    sizes.value = String(usdSize);
    exitReport.hidden = true;
    exitStatusShow(`Reading CoinGecko onchain data and quoting a ${sizeLabel(usdSize)} round trip on Jupiter…`);
    $("exitGo").disabled = true;
    history.replaceState(null, "", `/?exit=${encodeURIComponent(mint)}&usd=${usdSize}`);
    try {
      const res = await fetch(`/api/exit?mint=${encodeURIComponent(mint)}&usd=${usdSize}`);
      const body = await res.json().catch(() => null);
      if (!res.ok || !body || body.error) throw new Error((body && body.error) || `HTTP ${res.status}`);
      exitStatusShow("");
      renderExit(body);
    } catch (e) {
      exitStatusShow(e.message || String(e), true);
    } finally {
      $("exitGo").disabled = false;
    }
  }
  function renderExit(s) {
    const v = $("exitVerdict");
    v.textContent = s.verdict.rating;
    v.className = "verdict " + s.verdict.rating.toLowerCase();
    $("exitToken").textContent = `${s.symbol || "?"}${s.name && s.name !== s.symbol ? " · " + s.name : ""} · ${s.mint.slice(0, 4)}…${s.mint.slice(-4)}`;
    const me = s.exit && s.exit.sizes.find((x) => x.isUserSize);
    const head = $("exitHeadline");
    head.textContent = "";
    if (me && me.executableLossPct.value != null) {
      head.append(
        `A ${sizeLabel(s.sizeUsd)} round trip loses `,
        el("span", { class: "num" }, pct(me.executableLossPct.value)),
        " on two Jupiter quotes taken at the same moment",
        me.reserveImpliedLossPct.value != null ? `; deepest pool alone, no fees (estimate): ${pct(me.reserveImpliedLossPct.value)}` : ""
      );
    } else head.append(`No executable quotes for a round trip at ${sizeLabel(s.sizeUsd)}`);
    $("exitSentence").textContent = s.sentence;
    $("exitBot").href = s.deepLink;
    const reasons = $("exitReasons");
    reasons.textContent = "";
    for (const r of s.verdict.reasons) reasons.append(el("li", {}, r));

    const pool = s.exit && s.exit.reservePool.value;
    $("exitPool").textContent = pool ? `reserve: ${pool.pair || "deepest pool"}, ${usd(pool.reserveUsd, 0)} (CoinGecko)` : "";
    const t = $("exitSizes");
    t.textContent = "";
    t.append(
      el("tr", {}, el("th", {}, "Size"), el("th", { class: "r" }, "You get back"), el("th", { class: "r" }, "Round trip on Jupiter quotes"), el("th", { class: "r" }, "Deepest pool alone, no fees (estimate)"), el("th", { class: "r" }, "Gap"), el("th", {}, "Jupiter route (buy → sell)"))
    );
    for (const x of (s.exit && s.exit.sizes) || []) {
      const real = x.executableLossPct.value;
      const route = x.buy && x.sell ? `${x.buy.route.join(" › ")} → ${x.sell.route.join(" › ")}` : x.error || "no route";
      t.append(
        el(
          "tr",
          { class: x.isUserSize ? "worst" : "" },
          el("td", {}, sizeLabel(x.sizeUsd) + (x.isUserSize ? " (yours)" : "")),
          el("td", { class: "r" }, x.usdBack == null ? "–" : usd(x.usdBack)),
          el("td", { class: "r" + (real != null && real > 0 ? " pos" : "") }, real == null ? "no quote" : pct(real)),
          el("td", { class: "r" }, pct(x.reserveImpliedLossPct.value)),
          el("td", { class: "r" }, x.gapPct == null ? "–" : (x.gapPct > 0 ? "+" : "") + x.gapPct.toFixed(2) + " pt"),
          el("td", { class: "muted" }, route)
        )
      );
    }
    $("exitCaveat").textContent = s.exit ? s.exit.caveat : "";

    const g = $("exitGates");
    g.textContent = "";
    for (const x of s.gates) g.append(el("li", { class: "gate " + x.status }, el("b", {}, x.status === "pass" ? "✓" : x.status === "fail" ? "✗" : "?"), ` ${x.label}: `, el("span", { class: "muted" }, x.detail)));
    const m = $("exitMetrics");
    m.textContent = "";
    for (const x of s.metrics)
      m.append(el("tr", {}, el("td", {}, x.label), el("td", { class: "r" + (x.level === "caution" ? " pos" : "") }, x.text ?? "–"), el("td", { class: "muted" }, x.detail || x.note || "")));
    const at = (s.generatedAt || "").replace("T", " ").slice(0, 19);
    $("exitSources").textContent = `Checked ${at} UTC. Risk data: CoinGecko onchain API (${s.sources.filter((x) => x.provider === "coingecko").length} requests). Round trip: Jupiter quote API (quotes only; nothing is traded). Engine: Akratos Exit Radar.`;
    exitReport.hidden = false;
    exitReport.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  $("exitForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const mint = $("exitMint").value.trim();
    if (mint) runExit(mint, Number($("exitUsd").value));
  });
  for (const a of document.querySelectorAll("[data-mint]"))
    a.addEventListener("click", (e) => {
      e.preventDefault();
      runExit(a.dataset.mint, Number($("exitUsd").value));
    });
  $("exitCopy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      $("exitCopy").textContent = "Copied";
      setTimeout(() => ($("exitCopy").textContent = "Copy link"), 1500);
    } catch {}
  });
  // A token in an audit report: check what getting out of it costs now.
  window.fillAuditExit = (mint) => runExit(mint, Number($("exitUsd").value));

  // ---------- start ----------
  const q = new URLSearchParams(location.search);
  if (q.get("exit")) runExit(q.get("exit"), sizeFromUrl(q.get("usd")));
  if (q.get("sample")) loadSample();
  else if (q.get("wallet")) {
    walletInput.value = q.get("wallet");
    run(q.get("wallet"));
  }
})();
