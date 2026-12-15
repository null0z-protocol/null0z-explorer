// The Null0z explorer: pages and JSON over a database of blocks, which the reader (crates/explorer) fills
// through /ingest. A shielded transaction shows what the chain holds of it: how many notes it spends and
// makes, its fee and its transparent part.

const NETWORK = "Test network";
const TARGET = 60; // seconds a block
const COIN = 100000000;
const PAGE = 25;

export default {
  // The theme is the visitor's system setting unless the switch in the top bar set a cookie.
  async fetch(request, env) {
    const url = new URL(request.url);
    const theme = ((request.headers.get("cookie") || "").match(/(?:^|;\s*)theme=(light|dark)/) || [])[1] || "";
    if (url.pathname === "/theme") {
      const to = url.searchParams.get("to") === "light" ? "light" : "dark";
      const from = url.searchParams.get("back") || "/";
      const back = url.origin + (/^\/(?!\/)[\w\/?=&.-]*$/.test(from) ? from : "/");
      return new Response(null, { status: 302, headers: { location: back, "set-cookie": `theme=${to}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`, "cache-control": "no-store" } });
    }
    const response = await this.answer(request, env, url);
    if (!(response.headers.get("content-type") || "").startsWith("text/html")) return response;
    const here = encodeURIComponent(url.pathname + url.search);
    const html = (await response.text()).replace('<html lang="en">', `<html lang="en"${theme ? ` class="${theme}"` : ""}>`).replace(/\/theme\?to=(light|dark)"/g, `/theme?to=$1&amp;back=${here}"`);
    const headers = new Headers(response.headers);
    headers.set("vary", "Cookie");
    return new Response(html, { status: response.status, headers });
  },

  async answer(request, env, url) {
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/ingest") return await ingest(request, env);
      if (request.method !== "GET" && request.method !== "HEAD") return text("method not allowed", 405);
      if (path === "/style.css") return new Response(CSS, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=3600" } });
      if (path === "/favicon.svg") return new Response(LOGO, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } });
      if (path === "/robots.txt") return text("User-agent: *\nAllow: /$\nDisallow: /block/\nDisallow: /blocks\nDisallow: /txs\nDisallow: /tx/\nDisallow: /search\nDisallow: /theme\nDisallow: /api/\nDisallow: /treasury\nDisallow: /relays\nDisallow: /address/\n");
      if (path === "/") return await home(env);
      if (path === "/blocks") return await blocksPage(env, url);
      if (path === "/txs") return await txsPage(env);
      if (path === "/search") return await search(env, url);
      if (path === "/treasury") return await treasuryPage(env);
      if (path === "/relays") return await relaysPage(env);
      if (path === "/api") return await apiPage(env, url);
      let m;
      if ((m = path.match(/^\/block\/([0-9a-f]{1,128})$/))) return await blockPage(env, m[1]);
      if ((m = path.match(/^\/tx\/([0-9a-f]{128})$/))) return await txPage(env, m[1]);
      if ((m = path.match(/^\/address\/([rt]?nlz1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{84})$/))) return await addressPage(env, m[1]);
      if (path === "/api/tip") return json(tipOut(await stats(env)));
      if (path === "/api/blocks") return json((await blocks(env, number(url.searchParams.get("before")), PAGE)).map(blockOut));
      if (path === "/api/treasury") return json(treasuryOut(await treasury(env, PAGE)));
      if (path === "/api/relays") { const [list, pool, now] = await Promise.all([relays(env), relayPool(env), registered(env)]); return json({ pool: pool.pool, registered: now, registrations: list, paid: pool.paid }); }
      if ((m = path.match(/^\/api\/address\/([rt]?nlz1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{84})$/))) return json({ address: m[1], coins: await holdings(env, m[1]) });
      if ((m = path.match(/^\/api\/block\/([0-9a-f]{1,128})$/))) return json(await block(env, m[1]).then((b) => b && blockOut(b)));
      if ((m = path.match(/^\/api\/tx\/([0-9a-f]{128})$/))) return json(await tx(env, m[1]).then((t) => t && txOut(t)));
      if (path.startsWith("/api/")) return json(null);
      return page("Not found", `<h1>Not found</h1><p>No block or transaction is at this address.</p>`, 404);
    } catch (error) {
      return page("Error", `<h1>Something failed</h1><p>Try again in a minute.</p>`, 500);
    }
  },

  async scheduled(event, env) {
    const tip = await env.DB.prepare("SELECT height, time FROM blocks ORDER BY height DESC LIMIT 1").first();
    if (!tip) return;
    const now = Math.floor(Date.now() / 1000);
    const stalled = await meta(env, "stalled");
    if (now - tip.time > 30 * TARGET && stalled !== String(tip.height)) {
      await setMeta(env, "stalled", String(tip.height));
      await alert(env, `No block for ${Math.round((now - tip.time) / 60)} minutes. The last is block ${tip.height}.`);
    }
    const slot = `${new Date().toISOString().slice(0, 10)} ${Math.floor(new Date().getUTCHours() / 6) * 6}`;
    if ((await meta(env, "digest")) !== slot) {
      await setMeta(env, "digest", slot);
      const [s, now] = await Promise.all([stats(env), registered(env)]);
      const live = now.length;
      if (s.day.blocks > 0)
        await announce(
          env,
          `Null0z ${NETWORK.toLowerCase()}, last 24 hours\n` +
            `Height ${s.height}\nBlocks ${s.day.blocks}, average ${s.day.spacing} s\n` +
            `Transactions ${s.day.txs}\nHash rate about ${rate(s.hashrate)}\nRelays ${live}\n` +
            `https://explorer.null0z.org`,
        );
    }
  },
};

// Blocks from the reader, in order, as one array. The first replaces whatever stood at its height and above.
async function ingest(request, env) {
  const key = request.headers.get("authorization") || "";
  if (request.method !== "POST" || !env.INGEST_KEY || !same(key, `Bearer ${env.INGEST_KEY}`)) return text("no", 403);
  const list = await request.json();
  if (!Array.isArray(list) || list.length === 0 || list.length > 200) return text("bad", 400);
  for (let i = 1; i < list.length; i++) if (list[i].height !== list[i - 1].height + 1 || list[i].prev !== list[i - 1].id) return text("bad order", 400);
  const from = list[0].height;
  const old = await env.DB.prepare("SELECT id, (SELECT MAX(height) FROM blocks) AS top FROM blocks WHERE height = ?").bind(from).first();
  const run = [env.DB.prepare("DELETE FROM txs WHERE height >= ?").bind(from), env.DB.prepare("DELETE FROM blocks WHERE height >= ?").bind(from)];
  const addBlock = env.DB.prepare("INSERT INTO blocks (height,id,prev,time,difficulty,nonce,version,bytes,reward,fees,txs,merged,treasury,treasury_coin,relay_share,relay_pool,relay_paid,relays,treasury_vested,mined) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const addTx = env.DB.prepare("INSERT OR REPLACE INTO txs (id,height,place,inputs,outputs,fee,t_in,t_out,relay,pool,moved) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  for (const b of list) {
    run.push(addBlock.bind(b.height, b.id, b.prev, b.time, b.difficulty, String(b.nonce), b.version, b.bytes, b.reward, b.fees, b.txs.length, b.merged ? 1 : 0, Number(b.treasury) || 0, typeof b.treasury_coin === "string" ? b.treasury_coin : "", Number(b.relay_share) || 0, Number(b.relay_pool) || 0, JSON.stringify(Array.isArray(b.relay_paid) ? b.relay_paid : []), JSON.stringify(Array.isArray(b.relays) ? b.relays : []), Number(b.treasury_vested) || 0, JSON.stringify(Array.isArray(b.mined) ? b.mined : [])));
    b.txs.forEach((t, place) => run.push(addTx.bind(t.id, b.height, place, t.inputs, t.outputs, t.fee, JSON.stringify(t.t_in), JSON.stringify(t.t_out), JSON.stringify(t.relay || null), Number(t.pool) || 0, JSON.stringify(Array.isArray(t.moved) ? t.moved : []))));
  }
  const last = list[list.length - 1];
  if (/^[rt]?nlz1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{84}$/.test(last.treasury_to || "")) run.push(env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('treasury_to', ?)").bind(last.treasury_to));
  if (Number.isInteger(last.protocol)) run.push(env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('protocol', ?)").bind(String(last.protocol)));
  await env.DB.batch(run);
  if (old && old.id !== list[0].id && old.top - from + 1 >= 3) await alert(env, `The chain was reorganized ${old.top - from + 1} blocks deep, from block ${from}.`);
  if (await meta(env, "stalled")) {
    await setMeta(env, "stalled", "");
    await alert(env, `Blocks again: block ${list[list.length - 1].height}.`);
  }
  return text("ok");
}

async function stats(env) {
  const tip = await env.DB.prepare("SELECT * FROM blocks ORDER BY height DESC LIMIT 1").first();
  if (!tip) return { height: 0, day: { blocks: 0, txs: 0, spacing: 0 }, hashrate: 0, issued: 0, txs: 0 };
  const since = tip.time - 86400;
  const day = await env.DB.prepare("SELECT COUNT(*) AS blocks, COALESCE(SUM(txs),0) AS txs, COALESCE(SUM(merged),0) AS merged, MIN(time) AS first FROM blocks WHERE time > ?").bind(since).first();
  const all = await env.DB.prepare("SELECT COALESCE(SUM(reward - fees + treasury + relay_share),0) AS issued, COALESCE(SUM(txs),0) AS txs FROM blocks").first();
  const recent = await env.DB.prepare("SELECT AVG(difficulty) AS d FROM (SELECT difficulty FROM blocks ORDER BY height DESC LIMIT 30)").first();
  const spacing = day.blocks > 1 ? Math.round((tip.time - day.first) / (day.blocks - 1)) : 0;
  return { height: tip.height, id: tip.id, time: tip.time, difficulty: tip.difficulty, hashrate: recent.d / TARGET, issued: all.issued, txs: all.txs, day: { blocks: day.blocks, txs: day.txs, merged: day.merged, spacing }, protocol: await meta(env, "protocol") };
}

async function blocks(env, before, limit) {
  const q = before ? env.DB.prepare("SELECT * FROM blocks WHERE height < ? ORDER BY height DESC LIMIT ?").bind(before, limit) : env.DB.prepare("SELECT * FROM blocks ORDER BY height DESC LIMIT ?").bind(limit);
  return (await q.all()).results;
}

async function block(env, which) {
  const b = /^[0-9]{1,15}$/.test(which) ? await env.DB.prepare("SELECT * FROM blocks WHERE height = ?").bind(Number(which)).first() : await env.DB.prepare("SELECT * FROM blocks WHERE id = ?").bind(which).first();
  if (!b) return null;
  b.transactions = (await env.DB.prepare("SELECT * FROM txs WHERE height = ? ORDER BY place").bind(b.height).all()).results.map(open);
  return b;
}

async function tx(env, id) {
  const t = await env.DB.prepare("SELECT txs.*, blocks.time, blocks.id AS block FROM txs JOIN blocks ON blocks.height = txs.height WHERE txs.id = ?").bind(id).first();
  return t ? open(t) : null;
}

// The treasury: every block of its first four years sets aside a coin no transaction carries, its own from twice
// the block's height (protocol 15); a transparent input that names such a coin spends it.
async function treasury(env, limit) {
  const all = await env.DB.prepare("SELECT COALESCE(SUM(treasury),0) AS received, COALESCE(SUM(treasury_vested),0) AS vested, COUNT(CASE WHEN treasury > 0 THEN 1 END) AS blocks FROM blocks").first();
  const recent = (await env.DB.prepare("SELECT height, time, treasury, treasury_coin FROM blocks WHERE treasury > 0 ORDER BY height DESC LIMIT ?").bind(limit).all()).results;
  const spenders = (await env.DB.prepare("SELECT txs.id, txs.height, txs.t_in, blocks.time FROM txs JOIN blocks ON blocks.height = txs.height WHERE txs.t_in != '[]' ORDER BY txs.height DESC").all()).results;
  const named = [...new Set(spenders.flatMap((t) => JSON.parse(t.t_in).filter((i) => i.index === 0).map((i) => i.tx)))].slice(0, 90);
  const coins = named.length ? (await env.DB.prepare(`SELECT treasury_coin, treasury_vested, treasury FROM blocks WHERE treasury_coin IN (${named.map(() => "?").join(",")})`).bind(...named).all()).results : [];
  const value = new Map(coins.map((c) => [c.treasury_coin, c.treasury_vested || c.treasury]));
  const spends = spenders.map((t) => ({ id: t.id, height: t.height, time: t.time, value: JSON.parse(t.t_in).filter((i) => i.index === 0 && value.has(i.tx)).reduce((sum, i) => sum + value.get(i.tx), 0) })).filter((t) => t.value > 0);
  const spent = spends.reduce((sum, t) => sum + t.value, 0);
  return { address: await meta(env, "treasury_to"), received: all.received, vested: all.vested, blocks: all.blocks, spent, balance: all.vested - spent, recent, spends };
}

const tipOut = (s) => ({ height: s.height, id: s.id, time: s.time, difficulty: s.difficulty, hashrate: Math.round(s.hashrate), issued: s.issued, transactions: s.txs, protocol: Number(s.protocol) || null, last_24h: { blocks: s.day.blocks, transactions: s.day.txs, merge_mined: s.day.merged, seconds_between_blocks: s.day.spacing } });
const blockOut = (b) => ({ height: b.height, id: b.id, prev: b.prev, time: b.time, difficulty: b.difficulty, nonce: b.nonce, version: b.version, bytes: b.bytes, reward: b.reward + b.treasury + b.relay_share, miner: b.reward - b.fees, treasury: b.treasury, relay_share: b.relay_share, relay_pool: b.relay_pool, relay_paid: JSON.parse(b.relay_paid || "[]"), mined_in_open: JSON.parse(b.mined || "[]"), fees: b.fees, merge_mined: !!b.merged, transactions: b.transactions ? b.transactions.map(txOut) : b.txs });
const txOut = (t) => ({ id: t.id, height: t.height, ...(t.block ? { block: t.block, time: t.time } : {}), fee: t.fee, notes_spent: t.inputs, notes_made: t.outputs, public_in: t.t_in, public_out: t.t_out, relay: t.relay || null, pool: t.pool || 0, moved: t.moved || [] });
const treasuryOut = (r) => ({ address: r.address, received: r.received, vested: r.vested, spent: r.spent, balance: r.balance, paying_blocks: r.blocks, recent: r.recent.map((b) => ({ height: b.height, time: b.time, value: b.treasury })), spends: r.spends });

// A transaction row with its public parts parsed; outputs from before the reader wrote addresses have none.
function open(t) {
  const t_out = JSON.parse(t.t_out).map((o) => (typeof o === "number" ? { value: o, to: "" } : o));
  return { ...t, t_in: JSON.parse(t.t_in), t_out, relay: JSON.parse(t.relay || "null"), moved: JSON.parse(t.moved || "[]") };
}

// The public coins a transaction spends, each with its value and address: an output of an earlier
// transaction, or a treasury coin or a relay's pay, which no transaction carries.
async function spent(env, ins) {
  return Promise.all(ins.map(async (i) => {
    const from = await env.DB.prepare("SELECT t_out FROM txs WHERE id = ?").bind(i.tx).first();
    if (from) return { ...i, ...(open({ t_in: "[]", t_out: from.t_out }).t_out[i.index] || { value: 0, to: "" }) };
    const b = await env.DB.prepare("SELECT treasury, treasury_vested FROM blocks WHERE treasury_coin = ?").bind(i.tx).first();
    if (b) return { ...i, value: b.treasury_vested || b.treasury, to: await meta(env, "treasury_to"), treasury: true };
    const m = await env.DB.prepare("SELECT mined FROM blocks WHERE instr(mined, ?) > 0").bind(`"coin":"${i.tx}"`).first();
    const won = m ? JSON.parse(m.mined).find((c) => c.coin === i.tx) : null;
    if (won) return { ...i, value: won.value, to: won.to, mined: true };
    const p = await env.DB.prepare("SELECT relay_paid FROM blocks WHERE instr(relay_paid, ?) > 0").bind(`"coin":"${i.tx}"`).first();
    const paid = p ? JSON.parse(p.relay_paid).find((c) => c.coin === i.tx) : null;
    return { ...i, value: paid ? paid.value : 0, to: paid ? paid.to : "", relay_pay: !!paid };
  }));
}

// Every public coin an address received, relay pay and rewards taken in the open included, whether it is spent, and by which transaction.
async function holdings(env, to) {
  const rows = (await env.DB.prepare("SELECT txs.id, txs.height, txs.t_out, blocks.time FROM txs JOIN blocks ON blocks.height = txs.height WHERE instr(txs.t_out, ?) > 0 ORDER BY txs.height DESC").bind(to).all()).results;
  const coins = rows.flatMap((r) => open({ t_in: "[]", t_out: r.t_out }).t_out.map((o, index) => ({ ...o, index, id: r.id, height: r.height, time: r.time })).filter((o) => o.to === to));
  const paid = (await env.DB.prepare("SELECT height, time, relay_paid FROM blocks WHERE instr(relay_paid, ?) > 0 ORDER BY height DESC").bind(to).all()).results;
  coins.push(...paid.flatMap((b) => JSON.parse(b.relay_paid).filter((c) => c.to === to).map((c) => ({ value: c.value, to, index: 0, id: c.coin, height: b.height, time: b.time, relay_pay: true }))));
  const won = (await env.DB.prepare("SELECT height, time, mined FROM blocks WHERE instr(mined, ?) > 0 ORDER BY height DESC").bind(to).all()).results;
  coins.push(...won.flatMap((b) => JSON.parse(b.mined).filter((c) => c.to === to).map((c) => ({ value: c.value, to, index: 0, id: c.coin, height: b.height, time: b.time, mined: true }))));
  coins.sort((a, b) => b.height - a.height);
  for (const c of coins) {
    const by = await env.DB.prepare("SELECT id FROM txs WHERE instr(t_in, ?) > 0").bind(`"tx":"${c.id}","index":${c.index}}`).first();
    c.spent = by ? by.id : "";
  }
  return coins;
}

// The relays registered as the last block came, each with what its bond and its channels hold. Where a
// relay takes connections is not shown: a relay at home would have its address published.
async function registered(env) {
  const last = await env.DB.prepare("SELECT relays FROM blocks ORDER BY height DESC LIMIT 1").first();
  return JSON.parse((last && last.relays) || "[]");
}

// Outputs registered for relays: each transaction that carries a registration, a bond or a relay's channel, newest
// first.
async function relays(env) {
  const rows = (await env.DB.prepare("SELECT txs.id, txs.height, txs.t_out, txs.relay, blocks.time FROM txs JOIN blocks ON blocks.height = txs.height WHERE txs.relay != 'null' ORDER BY txs.height DESC").all()).results;
  return rows.map((r) => { const t = open({ t_in: "[]", ...r }); return { id: r.id, height: r.height, time: r.time, ...t.relay, value: (t.t_out[t.relay.bond] || { value: 0 }).value }; });
}

// What kind of payment the public fields show.
function kind(t) {
  const shielded = t.inputs + t.outputs > 0, pub = t.t_in.length + t.t_out.length > 0;
  if ((t.moved || []).length) return "Move";
  if (!pub) return "Private";
  if (!shielded) return "Public";
  if (t.t_in.length && !t.t_out.length) return "Shielded";
  if (t.t_out.length && !t.t_in.length) return "Unshielded";
  return "Mixed";
}

async function latestTxs(env, limit) {
  const q = "SELECT txs.*, blocks.time FROM txs JOIN blocks ON blocks.height = txs.height ORDER BY txs.height DESC, txs.place LIMIT ?";
  return (await env.DB.prepare(q).bind(limit).all()).results.map(open);
}

const ICON = {
  cube: `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 3l8 4.500v9L12 21l-8-4.500v-9zM4 7.500l8 4.500 8-4.500M12 12v9" fill="none" stroke="currentColor" stroke-width="1.500" stroke-linejoin="round"/></svg>`,
  doc: `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M7 3h10a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM9 8h6M9 12h6M9 16h4" fill="none" stroke="currentColor" stroke-width="1.500" stroke-linecap="round"/></svg>`,
  coin: `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M12 2.500l8.200 4.750v9.500L12 21.500l-8.200-4.750v-9.500z" fill="none" stroke="currentColor" stroke-width="1.500" stroke-linejoin="round"/><rect x="9.500" y="8" width="5" height="8" rx="2.500" fill="none" stroke="currentColor" stroke-width="1.500"/></svg>`,
  stack: `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><rect x="3" y="4" width="18" height="6" rx="1.500" fill="none" stroke="currentColor" stroke-width="1.500"/><rect x="3" y="14" width="18" height="6" rx="1.500" fill="none" stroke="currentColor" stroke-width="1.500"/><path d="M6.500 7h.01M6.500 17h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  gauge: `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M4 16a8 8 0 1 1 16 0M12 16l4-5" fill="none" stroke="currentColor" stroke-width="1.500" stroke-linecap="round"/><circle cx="12" cy="16" r="1.200" fill="currentColor"/></svg>`,
  clock: `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><circle cx="12" cy="12" r="8.500" fill="none" stroke="currentColor" stroke-width="1.500"/><path d="M12 7.500V12l3 2" fill="none" stroke="currentColor" stroke-width="1.500" stroke-linecap="round"/></svg>`,
};

const SEARCH = `<form class="search" action="/search" role="search"><input name="q" type="search" placeholder="Search by Block / Txn ID / Address" aria-label="Search" autocomplete="off" spellcheck="false"><button aria-label="Search"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="M16.500 16.500 21 21" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></form>`;

// The seconds between the last blocks, oldest first, as a line.
async function chart(env) {
  const rows = (await env.DB.prepare("SELECT height, time FROM blocks ORDER BY height DESC LIMIT 61").all()).results.reverse();
  if (rows.length < 3) return "";
  const gaps = rows.slice(1).map((r, i) => Math.max(0, r.time - rows[i].time));
  const top = Math.max(TARGET * 2, ...gaps);
  const points = gaps.map((g, i) => `${((i / (gaps.length - 1)) * 300).toFixed(1)},${(70 - (g / top) * 62).toFixed(1)}`).join(" ");
  const mark = (70 - (TARGET / top) * 62).toFixed(1);
  return `<div class="chart"><dt>Block time, last ${gaps.length} blocks</dt><svg viewBox="0 0 300 74" preserveAspectRatio="none" role="img" aria-label="Seconds between the last ${gaps.length} blocks"><path class="aim" d="M0 ${mark}H300"/><polyline points="${points}"/></svg><div class="axis"><span>${group(rows[1].height)}</span><span>target ${TARGET} s</span><span>${group(rows[rows.length - 1].height)}</span></div></div>`;
}

async function home(env) {
  const [s, list, txs, line] = await Promise.all([stats(env), blocks(env, 0, 6), latestTxs(env, 6), chart(env)]);
  const t = await env.DB.prepare("SELECT COALESCE(SUM(treasury),0) AS received FROM blocks").first();
  const panel = `<aside class="promo"><b>Mine on the test network</b><div><a class="btn" href="https://null0z.org/docs#start">Run a node</a><a class="btn ghost" href="/treasury">Treasury · ${coins(t.received)} NLZ</a></div></aside>`;
  const hero = `<section class="hero"><div class="wrap"><div><h1>The Null0z ${NETWORK} Explorer</h1></div>${panel}</div></section>`;
  if (!s.height) return page("Null0z explorer", `<h2>No blocks yet</h2>`, 200, 0, hero);
  const stat = (icon, name, value, note = "") => `<div><span class="ico">${ICON[icon]}</span><div><dt>${name}</dt><dd>${value}${note ? ` <small>${note}</small>` : ""}</dd></div></div>`;
  const tiles = `<dl class="stats card">
<div class="pair">${stat("coin", "Coins issued", `${coins(s.issued)} NLZ`)}${stat("gauge", "Network hash rate", rate(s.hashrate), `difficulty ${group(s.difficulty)}`)}</div>
<div class="pair">${stat("stack", "Transactions", group(s.txs), `(${group(s.day.txs)} in 24 h)`)}${stat("clock", "Latest block", group(s.height), `<time datetime="${iso(s.time)}">${ago(s.time)}</time>${s.protocol ? ` · protocol ${s.protocol}` : ""}`)}</div>
${line}
</dl>`;
  const blockRows = list.map((b) => `<li><span class="tag">${ICON.cube}</span><div><a href="/block/${b.height}">${group(b.height)}</a><small><time datetime="${iso(b.time)}">${ago(b.time)}</time></small></div><div class="mid"><span>Block ID <a class="hash" href="/block/${b.height}">${short(b.id)}</a></span><small><a href="/block/${b.height}">${b.txs} ${b.txs === 1 ? "txn" : "txns"}</a> · ${group(b.bytes)} bytes</small></div><span class="amount">${coins(b.reward + b.treasury + b.relay_share)} NLZ</span></li>`).join("");
  const txRows = txs.map((t) => `<li><span class="tag">${ICON.doc}</span><div><a class="hash" href="/tx/${t.id}">${short(t.id)}</a><small><time datetime="${iso(t.time)}">${ago(t.time)}</time></small></div><div class="mid"><span>${kind(t)}</span><small>Block <a href="/block/${t.height}">${group(t.height)}</a> · ${t.inputs} in, ${t.outputs} out</small></div><span class="amount">Fee ${coins(t.fee)}</span></li>`).join("");
  const body = `${tiles}
<div class="cols">
<section class="card"><h2>Latest Blocks</h2><ul class="feed">${blockRows}</ul><a class="more" href="/blocks">View all blocks →</a></section>
<section class="card"><h2>Latest Transactions</h2>${txRows ? `<ul class="feed">${txRows}</ul>` : `<p class="quiet pad">No payment has been mined yet.</p>`}<a class="more" href="/txs">View all transactions →</a></section>
</div>`;
  return page("Null0z explorer", body, 200, 10, hero);
}

async function txsPage(env) {
  const list = await latestTxs(env, 50);
  const rows = list.map((t) => `<tr><td class="hash"><a href="/tx/${t.id}">${short(t.id)}</a></td><td>${kind(t)}</td><td><a href="/block/${t.height}">${group(t.height)}</a></td><td><time datetime="${iso(t.time)}">${ago(t.time)}</time></td><td class="n">${t.inputs}</td><td class="n">${t.outputs}</td><td class="n">${coins(t.fee)}</td></tr>`).join("");
  return page("Transactions", `<h1>Transactions</h1><div class="card scroll"><table><thead><tr><th>Txn ID</th><th>Kind</th><th>Block</th><th>Mined</th><th class="n">Notes spent</th><th class="n">Notes made</th><th class="n">Fee (NLZ)</th></tr></thead><tbody>${rows}</tbody></table></div>`, 200, 10);
}

async function blocksPage(env, url) {
  const before = number(url.searchParams.get("before"));
  const list = await blocks(env, before, PAGE);
  const rows = list.map((b) => `<tr><td><a href="/block/${b.height}">${group(b.height)}</a></td><td class="hash"><a href="/block/${b.height}">${short(b.id)}</a></td><td><time datetime="${iso(b.time)}">${ago(b.time)}</time></td><td class="n">${b.txs}</td><td class="n">${group(b.difficulty)}</td><td class="n">${group(b.bytes)}</td><td class="n">${coins(b.reward + b.treasury + b.relay_share)}</td></tr>`).join("");
  const last = list.length ? list[list.length - 1].height : 0;
  const nav = `<nav class="pages">${before ? `<a href="/blocks">Newest</a>` : `<span></span>`}${last > 0 ? `<a href="/blocks?before=${last}">Older</a>` : ""}</nav>`;
  return page("Blocks", `<h1>Blocks</h1><div class="card scroll"><table><thead><tr><th>Height</th><th>Block ID</th><th>Mined</th><th class="n">Transactions</th><th class="n">Difficulty</th><th class="n">Bytes</th><th class="n">Reward (NLZ)</th></tr></thead><tbody>${rows}</tbody></table></div>${nav}`, 200, before ? 60 : 10);
}

async function blockPage(env, which) {
  const b = await block(env, which);
  if (!b) return page("Block not found", `<h1>Block not found</h1><p>No block <code>${which.slice(0, 20)}</code>.</p>`, 404);
  const tip = (await env.DB.prepare("SELECT MAX(height) AS h FROM blocks").first()).h;
  const rows = b.transactions.map((t) => `<tr><td class="hash"><a href="/tx/${t.id}">${short(t.id)}</a></td><td>${kind(t)}</td><td class="n">${t.inputs}</td><td class="n">${t.outputs}</td><td class="n">${coins(t.fee)}</td></tr>`).join("");
  const body = `<h1>Block ${group(b.height)}</h1>
<nav class="pages">${b.height > 0 ? `<a href="/block/${b.height - 1}">Previous</a>` : `<span></span>`}${b.height < tip ? `<a href="/block/${b.height + 1}">Next</a>` : ""}</nav>
<dl class="facts card">
${fact("Block ID", `<code>${b.id}</code>`)}
${fact("Previous block", b.height > 0 ? `<a href="/block/${b.height - 1}"><code>${b.prev}</code></a>` : `<code>${b.prev}</code>`)}
${fact("Mined", `<time datetime="${iso(b.time)}">${date(b.time)}</time> (${ago(b.time)})`)}
${fact("Confirmations", group(tip - b.height + 1))}
${fact("Difficulty", group(b.difficulty))}
${fact("Merge mined", b.merged ? "Yes, with Monero" : "No")}
${fact("Nonce", b.nonce)}
${fact("Version", b.version)}
${fact("Bytes, proofs apart", group(b.bytes))}
${fact("Block reward", `${coins(b.reward + b.treasury + b.relay_share)} NLZ`)}
${fact("Miner", `${coins(b.reward - b.fees)} NLZ`)}
${fact("Relay", `<a href="/relays">${coins(b.relay_share)} NLZ</a>`)}
${fact("Treasury", `<a href="/treasury">${coins(b.treasury)} NLZ</a>`)}
${fact("Fees", `${coins(b.fees)} NLZ`)}
</dl>
${minedTable(JSON.parse(b.mined || "[]"))}
${paidTable(JSON.parse(b.relay_paid || "[]"))}
<h2>Transactions (${b.transactions.length})</h2>
${b.transactions.length ? `<div class="card scroll"><table><thead><tr><th>Transaction</th><th>Kind</th><th class="n">Notes spent</th><th class="n">Notes made</th><th class="n">Fee (NLZ)</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="quiet">The block holds its reward and no payment.</p>`}`;
  return page(`Block ${b.height}`, body, 200, 30);
}

async function txPage(env, id) {
  const t = await tx(env, id);
  if (!t) return page("Transaction not found", `<h1>Transaction not found</h1><p>No mined transaction has this ID.</p>`, 404);
  const tip = (await env.DB.prepare("SELECT MAX(height) AS h FROM blocks").first()).h;
  const from = await spent(env, t.t_in);
  const ins = from.map((i) => `<tr><td>${i.treasury ? `<a href="/treasury">Treasury coin</a>` : i.mined ? "Block reward" : `<a class="hash" href="/tx/${i.tx}">${short(i.tx)}</a> #${i.index}`}</td><td class="hash">${addr(i.to)}${Number.isInteger(i.k) ? ` <small>${i.k} of ${i.n}</small>` : ""}</td><td class="n">${coins(i.value)}</td></tr>`).join("");
  const outs = t.t_out.map((o, i) => `<tr><td>#${i}${t.relay && t.relay.bond === i ? ` <a href="/relays">relay bond</a>` : ""}</td><td class="hash">${addr(o.to)}</td><td class="n">${coins(o.value)}</td></tr>`).join("");
  const table = (rows) => `<div class="card scroll"><table><thead><tr><th>Coin</th><th>Address</th><th class="n">Amount (NLZ)</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  const body = `<h1>Transaction</h1>
<dl class="facts card">
${fact("Transaction ID", `<code>${t.id}</code>`)}
${fact("Kind", kind(t))}
${fact("Block", `<a href="/block/${t.height}">${group(t.height)}</a>`)}
${fact("Mined", `<time datetime="${iso(t.time)}">${date(t.time)}</time> (${ago(t.time)})`)}
${fact("Confirmations", group(tip - t.height + 1))}
${fact("Fee", `${coins(t.fee)} NLZ`)}
${fact("Notes spent", t.inputs)}
${fact("Notes made", t.outputs)}
${t.moved.length ? fact("Moved to the newest pool", `${coins(t.moved.reduce((sum, v) => sum + v, 0))} NLZ in ${t.moved.length} note${t.moved.length === 1 ? "" : "s"}`) : ""}
${t.inputs + t.outputs + t.moved.length ? fact("Pool", t.pool) : ""}
</dl>
${ins ? `<h2>Public inputs</h2>${table(ins)}` : ""}
${outs ? `<h2>Public outputs</h2>${table(outs)}` : ""}
${t.relay ? `<h2>Relay</h2><dl class="facts card">
${fact("Relay", `<code>${t.relay.name}</code>`)}
${fact(t.relay.receiver ? "Channel" : "Bond", `${coins((t.t_out[t.relay.bond] || { value: 0 }).value)} NLZ, output #${t.relay.bond}`)}
${t.relay.receiver ? fact("Receiver", addr(t.relay.receiver)) : ""}
${fact("Registered until", `block ${group(t.relay.until)}`)}
${fact("Returns to", addr(t.relay.owner))}
</dl>` : ""}`;
  return page("Transaction", body, 200, 30);
}

async function treasuryPage(env) {
  const r = await treasury(env, PAGE);
  const got = r.recent.map((b) => `<tr><td><a href="/block/${b.height}">${group(b.height)}</a></td><td><time datetime="${iso(b.time)}">${ago(b.time)}</time></td><td class="n">${coins(b.treasury)}</td></tr>`).join("");
  const out = r.spends.map((t) => `<tr><td class="hash"><a href="/tx/${t.id}">${short(t.id)}</a></td><td><a href="/block/${t.height}">${group(t.height)}</a></td><td><time datetime="${iso(t.time)}">${ago(t.time)}</time></td><td class="n">${coins(t.value)}</td></tr>`).join("");
  const body = `<h1>Treasury</h1>
<dl class="facts card">
${fact("Address", r.address ? `<a href="/address/${r.address}"><code class="wide-code">${r.address}</code></a>` : "Shown once the reader has sent a block")}
${fact("Balance", `${coins(r.balance)} NLZ`)}
${fact("Set aside", `${coins(r.received)} NLZ in ${group(r.blocks)} blocks`)}
${fact("Vested", `${coins(r.vested)} NLZ`)}
${fact("Spent", `${coins(r.spent)} NLZ`)}
${fact("Share", "6.9% of new coins, first four years, vested by year 8")}
</dl>
<h2>Received</h2>
${got ? `<div class="card scroll"><table><thead><tr><th>Block</th><th>Mined</th><th class="n">Amount (NLZ)</th></tr></thead><tbody>${got}</tbody></table></div>` : `<p class="quiet">No block has paid the treasury yet.</p>`}
<h2>Spent</h2>
${out ? `<div class="card scroll"><table><thead><tr><th>Transaction</th><th>Block</th><th>Mined</th><th class="n">Amount (NLZ)</th></tr></thead><tbody>${out}</tbody></table></div>` : `<p class="quiet">The treasury has spent nothing.</p>`}`;
  return page("Treasury", body, 200, 30);
}

async function addressPage(env, to) {
  if (to === (await meta(env, "treasury_to"))) return Response.redirect("https://explorer.null0z.org/treasury", 302);
  const list = await holdings(env, to);
  const received = list.reduce((sum, c) => sum + c.value, 0);
  const left = list.filter((c) => !c.spent).reduce((sum, c) => sum + c.value, 0);
  const rows = list.map((c) => `<tr><td class="hash">${c.relay_pay ? `<a href="/block/${c.height}">Relay pay</a>` : c.mined ? `<a href="/block/${c.height}">Block reward</a>` : `<a href="/tx/${c.id}">${short(c.id)}</a> #${c.index}`}</td><td><a href="/block/${c.height}">${group(c.height)}</a></td><td><time datetime="${iso(c.time)}">${ago(c.time)}</time></td><td>${c.spent ? `<a href="/tx/${c.spent}">Spent</a>` : "Unspent"}</td><td class="n">${coins(c.value)}</td></tr>`).join("");
  const body = `<h1>Address</h1>
<dl class="facts card">
${fact("Address", `<code class="wide-code">${to}</code>`)}
${fact("Balance", `${coins(left)} NLZ`)}
${fact("Received", `${coins(received)} NLZ in ${list.length} ${list.length === 1 ? "coin" : "coins"}`)}
</dl>
<h2>Coins</h2>
${rows ? `<div class="card scroll"><table><thead><tr><th>Coin</th><th>Block</th><th>Mined</th><th>State</th><th class="n">Amount (NLZ)</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="quiet">None.</p>`}`;
  return page("Address", body, 200, 30);
}

// The relays' pool after the last block, and every period's pay so far, newest first.
async function relayPool(env) {
  const last = await env.DB.prepare("SELECT relay_pool FROM blocks ORDER BY height DESC LIMIT 1").first();
  const paid = (await env.DB.prepare("SELECT height, time, relay_paid FROM blocks WHERE relay_paid != '[]' ORDER BY height DESC").all()).results.map((b) => ({ height: b.height, time: b.time, coins: JSON.parse(b.relay_paid) }));
  return { pool: last ? last.relay_pool : 0, paid };
}

// A miner's reward taken in the open, as a table.
function minedTable(list) {
  if (!list.length) return "";
  const rows = list.map((c) => `<tr><td class="hash">${addr(c.to)}</td><td class="n">${coins(c.value)}</td></tr>`).join("");
  return `<h2>Reward in the open</h2><div class="card scroll"><table><thead><tr><th>Paid to</th><th class="n">Amount (NLZ)</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

// A period's pay to the relays, as a table.
function paidTable(list) {
  if (!list.length) return "";
  const rows = list.map((c) => `<tr><td class="hash"><code>${short(c.name)}</code></td><td class="hash">${addr(c.to)}</td><td class="n">${coins(c.value)}</td></tr>`).join("");
  return `<h2>Relay pay</h2><div class="card scroll"><table><thead><tr><th>Relay</th><th>Paid to</th><th class="n">Amount (NLZ)</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

async function relaysPage(env) {
  const [list, tip, pool, now] = await Promise.all([relays(env), env.DB.prepare("SELECT MAX(height) AS h FROM blocks").first(), relayPool(env), registered(env)]);
  const total = pool.paid.reduce((sum, p) => sum + p.coins.reduce((s, c) => s + c.value, 0), 0);
  const periods = pool.paid.map((p) => `<tr><td><a href="/block/${p.height}">${group(p.height)}</a></td><td><time datetime="${iso(p.time)}">${ago(p.time)}</time></td><td class="n">${group(p.coins.length)}</td><td class="n">${coins(p.coins.reduce((s, c) => s + c.value, 0))}</td></tr>`).join("");
  const rows = list.map((r) => `<tr><td class="hash"><code>${short(r.name)}</code></td><td>${r.receiver ? "Channel" : "Bond"}</td><td class="n">${coins(r.value)}</td><td><a href="/block/${r.height}">${group(r.height)}</a></td><td>${group(r.until)}</td><td>${r.until > tip.h ? "Active" : "Ended"}</td><td class="hash"><a href="/tx/${r.id}">${short(r.id)}</a></td></tr>`).join("");
  const relayRows = now.map((r) => `<tr><td class="hash"><code>${short(r.name)}</code></td><td class="n">${coins(r.bond)}</td><td class="n">${coins(r.channels)}</td><td>${group(r.until)}</td></tr>`).join("");
  const body = `<h1>Relays</h1>
<dl class="facts card">
${fact("Relay pool", `${coins(pool.pool)} NLZ`)}
${fact("Paid to relays", `${coins(total)} NLZ`)}
${fact("Active relays", group(now.length))}
${fact("Bonded", `${coins(now.reduce((sum, r) => sum + r.bond, 0))} NLZ`)}
${fact("In channels", `${coins(now.reduce((sum, r) => sum + r.channels, 0))} NLZ`)}
</dl>
<h2>Active</h2>
${relayRows ? `<div class="card scroll"><table><thead><tr><th>Relay</th><th class="n">Bond (NLZ)</th><th class="n">In channels (NLZ)</th><th>Until block</th></tr></thead><tbody>${relayRows}</tbody></table></div>` : `<p class="quiet">None.</p>`}
<h2>Registrations</h2>
${rows ? `<div class="card scroll"><table><thead><tr><th>Relay</th><th>Kind</th><th class="n">Amount (NLZ)</th><th>From block</th><th>Until block</th><th>State</th><th>Transaction</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="quiet">None.</p>`}
<h2>Pay</h2>
${periods ? `<div class="card scroll"><table><thead><tr><th>Block</th><th>Paid</th><th class="n">Relays</th><th class="n">Amount (NLZ)</th></tr></thead><tbody>${periods}</tbody></table></div>` : `<p class="quiet">None.</p>`}`;
  return page("Relays", body, 200, 30);
}

async function apiPage(env, url) {
  const origin = url.origin;
  const [s, list, r, last] = await Promise.all([stats(env), blocks(env, 0, 2), treasury(env, 2), latestTxs(env, 1)]);
  const one = list[0] ? await block(env, String(list[0].height)) : null;
  const t = last[0] ? await tx(env, last[0].id) : null;
  const show = (v) => `<pre>${JSON.stringify(v, null, 2).replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`;
  const route = (path, about, example, params = "") => `<section class="card pad"><div class="route"><b>GET</b><span>${path}</span></div><p>${about}</p>${params}${example === undefined ? "" : show(example)}</section>`;
  const body = `<div class="ref"><h1>API</h1>
<p>JSON at <code>${origin}/api/</code>. No key needed.</p>
<dl class="facts card">
${fact("Amounts", "1 NLZ = 100,000,000 units")}
${fact("Times", "Unix seconds, UTC")}
${fact("IDs", "128 hex characters")}
${fact("Not found", `404 <code>{"error": "not found"}</code>`)}
</dl>
<h2>Chain tip</h2>
${route("/api/tip", "The last block and network figures.", tipOut(s))}
<h2>Blocks</h2>
${route("/api/blocks", `The ${PAGE} newest blocks.`, list.map(blockOut).slice(0, 1).concat(list.length > 1 ? ["…"] : []), `<p><code>?before=100</code>: the ${PAGE} blocks below a height.</p>`)}
<h2>One block</h2>
${route("/api/block/{height or id}", "A block and its transactions.", one ? blockOut(one) : undefined)}
<h2>One transaction</h2>
${route("/api/tx/{id}", "A mined transaction.", t ? txOut(t) : undefined)}
<h2>Treasury</h2>
${route("/api/treasury", "The treasury's address, balance, receipts and spends.", { ...treasuryOut(r), address: r.address ? `${r.address.slice(0, 24)}…` : null })}
<h2>Address</h2>
${route("/api/address/{t…}", "A public address's coins, spent and unspent.", undefined)}
<h2>Relays</h2>
${route("/api/relays", "Registered relays, each with its bond, how much of it is in channels, its term; every registration, bonds and channels; the relay pool and each period's pay.", undefined)}
</div>`;
  return page("API", body, 200, 30);
}

async function search(env, url) {
  const q = (url.searchParams.get("q") || "").trim().toLowerCase().replace(/[,\s]/g, "");
  if (/^[0-9]{1,15}$/.test(q)) return Response.redirect(`${url.origin}/block/${q}`, 302);
  if (/^[rt]?nlz1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{84}$/.test(q)) return Response.redirect(`${url.origin}/address/${q}`, 302);
  if (/^[0-9a-f]{128}$/.test(q)) {
    if (await env.DB.prepare("SELECT 1 FROM txs WHERE id = ?").bind(q).first()) return Response.redirect(`${url.origin}/tx/${q}`, 302);
    return Response.redirect(`${url.origin}/block/${q}`, 302);
  }
  return page("Search", `<h1>Nothing found</h1><p>Search by block height, block ID, transaction ID or public address.</p>`, 404);
}

function page(title, body, status = 200, cache = 0, hero = "") {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}${title === "Null0z explorer" ? "" : " · Null0z explorer"}</title>
<meta name="description" content="Null0z block explorer: blocks, transactions, difficulty and hash rate of the Null0z (NLZ) test network.">
<meta property="og:title" content="Null0z explorer">
<meta property="og:description" content="Blocks, transactions, difficulty and hash rate of the Null0z test network.">
<meta property="og:image" content="https://null0z.org/card.png">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:site" content="@Null0z">${title === "Null0z explorer" ? '\n<link rel="canonical" href="https://explorer.null0z.org/">' : '\n<meta name="robots" content="noindex">'}
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/style.css?v=8">
</head>
<body>
<div class="bar">
<div class="top"><div class="wrap"><span>Network: <b>${NETWORK}</b></span><span>Block time: <b>${TARGET} s</b></span><span class="theme"><a class="to-light" href="/theme?to=light" rel="nofollow" aria-label="Light mode" title="Light mode"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="12" r="4.500" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 2v2.500M12 19.500V22M2 12h2.500M19.500 12H22M4.900 4.900l1.800 1.800M17.300 17.300l1.800 1.800M4.900 19.100l1.800-1.800M17.300 6.700l1.800-1.800" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></a><a class="to-dark" href="/theme?to=dark" rel="nofollow" aria-label="Dark mode" title="Dark mode"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M20 14.500A8 8 0 0 1 9.500 4a8 8 0 1 0 10.500 10.500z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg></a></span></div></div>
<header><div class="wrap">
<a class="brand" href="/">${LOGO.replaceAll('stroke="#3ee6b0"', 'stroke="currentColor"').replace('width="22" height="22"', 'width="30" height="30"')}<span>Null0z<em>scan</em></span></a>
${SEARCH}
<nav aria-label="Explorer">
<a class="here" href="/">Home</a>
<div class="menu"><button type="button">Blockchain</button><div class="drop"><a href="/blocks">View Blocks</a><a href="/txs">Transactions</a><a href="/treasury">Treasury</a><a href="/relays">Relays</a><hr><a href="/api">API</a></div></div>
<div class="menu"><button type="button">Resources</button><div class="drop"><a href="https://null0z.org/docs">Documentation</a><a href="https://null0z.org/technology">Technology</a><a href="https://null0z.org/docs#start">Run a node</a><a href="https://github.com/null0z-protocol/null0z">Source code</a></div></div>
<div class="menu"><button type="button">Community</button><div class="drop"><a href="https://discord.gg/T7kuRMAeT7">Discord</a><a href="https://t.me/null0z_protocol">Telegram</a><a href="https://x.com/Null0z">X</a></div></div>
<a href="https://null0z.org">null0z.org</a>
</nav>
</div></header>
</div>
${hero}
<main class="wrap${hero ? " lift" : ""}">${body}</main>
<footer><div class="wrap"><span>Null0z explorer · ${NETWORK}</span><a href="https://null0z.org">Website</a><a href="https://null0z.org/docs">Documentation</a><a href="https://github.com/null0z-protocol/null0z">Source</a><a href="https://discord.gg/T7kuRMAeT7">Discord</a><a href="https://t.me/null0z_protocol">Telegram</a><a href="/api">API</a></div></footer>
</body>
</html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": cache ? `public, max-age=${cache}` : "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" } });
}

const addr = (to) => (to ? `<a href="/address/${to}">${to.slice(0, 14)}…${to.slice(-8)}</a>` : "");
const fact = (name, value) => `<div><dt>${name}</dt><dd>${value}</dd></div>`;
const text = (body, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
const json = (value) => new Response(JSON.stringify(value === null ? { error: "not found" } : value, null, 2) + "\n", { status: value === null ? 404 : 200, headers: { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "public, max-age=10" } });
const number = (s) => (/^[0-9]{1,15}$/.test(s || "") ? Number(s) : 0);
const group = (n) => Math.round(n).toLocaleString("en-US");
const short = (id) => `${id.slice(0, 12)}…${id.slice(-8)}`;
const iso = (t) => new Date(t * 1000).toISOString();
const date = (t) => iso(t).replace("T", " ").replace(".000Z", " UTC");
const coins = (units, places = 8) => (units / COIN).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: places });

function ago(t) {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - t);
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function rate(h) {
  const units = ["H/s", "kH/s", "MH/s", "GH/s", "TH/s"];
  let i = 0;
  while (h >= 1000 && i < units.length - 1) (h /= 1000), i++;
  return `${h >= 100 || i === 0 ? Math.round(h) : h.toFixed(1)} ${units[i]}`;
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function meta(env, key) {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first();
  return row ? row.value : "";
}

const setMeta = (env, key, value) => env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").bind(key, value).run();

// The day's figures: to the Discord channel and the Telegram channel, where each is set.
async function announce(env, message) {
  await alert(env, message);
  if (env.TELEGRAM_TOKEN && env.TELEGRAM_CHAT) await post(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, { chat_id: env.TELEGRAM_CHAT, text: message, disable_web_page_preview: true });
}

// A chain that stands still or is reorganized: to the Discord channel alone.
async function alert(env, message) {
  if (!env.DISCORD_WEBHOOK) return;
  const r = await fetch(env.DISCORD_WEBHOOK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "Null0z network", avatar_url: "https://null0z.org/avatar.png", content: message, allowed_mentions: { parse: [] } }) }).catch((e) => ({ status: String(e) }));
  await setMeta(env, "discord", `${new Date().toISOString()} ${r.status}`);
}

const post = (to, body) => fetch(to, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});

const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="22" height="22" aria-hidden="true"><path fill="none" stroke="#3ee6b0" stroke-width="5" stroke-linejoin="round" d="M32 6l22.5 13v26L32 58 9.500 45V19z"/><rect x="24" y="20" width="16" height="24" rx="8" fill="none" stroke="#3ee6b0" stroke-width="5"/><path stroke="#3ee6b0" stroke-width="5" stroke-linecap="round" d="M27 41l10-18"/></svg>`;

const CSS = `:root{--bg:#0c0c0c;--panel:#111211;--line:#242624;--edge:#343734;--link:#3ee6b0;--on:#06120e;--head:#fff;--text:#e8e6e0;--muted:#a3a19b;--faint:#7a7c78;--row:rgba(255,255,255,.02);--tile:#181a18;--shadow:none;color-scheme:dark;--mono:"Cascadia Mono",Consolas,"DejaVu Sans Mono",Menlo,monospace;--sans:Roboto,"Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif}
:root.light{--bg:#f8f9fa;--panel:#fff;--line:#e9ecef;--edge:#dee2e6;--link:#0784c3;--on:#fff;--head:#212529;--text:#212529;--muted:#6c757d;--faint:#8c98a4;--row:#f8f9fa;--tile:#f8f9fa;--shadow:0 .5rem 1.2rem rgba(189,197,209,.2);color-scheme:light}
@media (prefers-color-scheme:light){:root:not(.dark){--bg:#f8f9fa;--panel:#fff;--line:#e9ecef;--edge:#dee2e6;--link:#0784c3;--on:#fff;--head:#212529;--text:#212529;--muted:#6c757d;--faint:#8c98a4;--row:#f8f9fa;--tile:#f8f9fa;--shadow:0 .5rem 1.2rem rgba(189,197,209,.2);color-scheme:light}}
*{box-sizing:border-box;scrollbar-width:thin;scrollbar-color:var(--edge) transparent}
html{background:var(--bg);-webkit-text-size-adjust:100%}
body{margin:0;color:var(--text);font:14.500px/1.5 var(--sans);-webkit-font-smoothing:antialiased}
.wrap{max-width:1400px;margin:0 auto;padding:0 28px}
a{color:var(--link);text-decoration:none}
a:hover{text-decoration:underline}
a:focus-visible,input:focus-visible,button:focus-visible{outline:2px solid var(--link);outline-offset:2px}
.top{background:var(--panel);border-bottom:1px solid var(--line);font-size:12.500px;color:var(--muted)}
.top .wrap{display:flex;align-items:center;gap:18px;height:46px}
.top b{font-weight:400;color:var(--link)}
.theme{margin-left:auto;display:flex}
.theme a{display:flex;align-items:center;justify-content:center;width:34px;height:34px;border:1px solid var(--line);border-radius:8px;color:var(--text);background:var(--tile)}
.theme .to-dark{display:none}
:root.light .theme .to-dark{display:flex}
:root.light .theme .to-light{display:none}
@media (prefers-color-scheme:light){:root:not(.dark) .theme .to-dark{display:flex}:root:not(.dark) .theme .to-light{display:none}}
.bar{position:sticky;top:0;z-index:20}
header{background:var(--panel);border-bottom:1px solid var(--line);position:relative}
header .wrap{display:flex;align-items:center;gap:24px;height:56px}
.brand{display:flex;align-items:center;gap:8px;color:var(--head);font-weight:500;font-size:22px;letter-spacing:-.01em}
.brand:hover{text-decoration:none}
.brand svg{color:var(--link)}
.brand em{font-style:normal;color:var(--muted);font-weight:400}
header nav{display:flex;align-items:center;gap:6px;margin-left:auto;height:100%}
header nav>a,.menu>button{font:inherit;color:var(--text);background:none;border:0;padding:0 12px;height:100%;display:flex;align-items:center;cursor:pointer}
header nav>a:hover,.menu:hover>button,header nav>a.here{color:var(--link);text-decoration:none}
.menu{position:relative;height:100%}
.menu>button::after{content:"";width:6px;height:6px;border-right:1.500px solid currentColor;border-bottom:1.500px solid currentColor;transform:rotate(45deg);margin:-3px 0 0 8px}
.drop{display:none;position:absolute;right:0;top:100%;min-width:230px;background:var(--panel);border:1px solid var(--line);border-top:2px solid var(--link);border-radius:0 0 10px 10px;padding:8px;box-shadow:0 .5rem 1.2rem rgba(0,0,0,.12)}
.menu:hover .drop,.menu:focus-within .drop{display:block}
.drop a{display:block;padding:8px 12px;border-radius:8px;color:var(--text);font-size:14px}
.drop a:hover{background:var(--tile);text-decoration:none}
.drop hr{border:0;border-top:1px solid var(--line);margin:6px 4px}
.hero .wrap{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(280px,1fr);gap:40px;align-items:center}
.promo{display:flex;flex-direction:column;gap:8px;padding:20px 22px;border:1px solid rgba(255,255,255,.14);border-radius:12px;background:rgba(255,255,255,.06);backdrop-filter:blur(4px)}
.promo b{font-size:16px;font-weight:500;color:#fff}
.promo span{font-size:13.500px;color:rgba(255,255,255,.75)}
.promo div{display:flex;gap:10px;flex-wrap:wrap;margin-top:6px}
.btn{display:inline-flex;align-items:center;height:36px;padding:0 14px;border-radius:8px;background:var(--link);color:var(--on);font-size:13.500px;font-weight:500}
.btn:hover{text-decoration:none;filter:brightness(1.08)}
.btn.ghost{background:transparent;color:#fff;border:1px solid rgba(255,255,255,.3)}
header .search{flex:1;max-width:460px;margin-left:8px;padding:3px}
header .search input{padding:5px 10px;font-size:14px}
header .search button{width:32px;height:30px}
.hero{background:radial-gradient(900px 300px at 85% 0,rgba(62,230,176,.28),transparent 70%),radial-gradient(700px 260px at 10% 110%,rgba(7,132,195,.45),transparent 70%),linear-gradient(120deg,#071421,#0c2a3f 55%,#0a1f2c);padding:48px 0 96px;color:#fff}
.hero h1{font-size:21px;font-weight:500;margin:0 0 14px;color:#fff}
.hero p{margin:14px 0 0;font-size:13.500px;color:rgba(255,255,255,.75)}
.sub{border-bottom:1px solid var(--line);padding:12px 0;background:var(--panel)}
.search{display:flex;align-items:center;border:1px solid var(--edge);border-radius:10px;background:var(--panel);padding:5px}
.search:focus-within{border-color:var(--link)}
.search input{flex:1;min-width:0;border:0;background:none;color:var(--text);font:inherit;padding:7px 12px;outline:0}
.search input::placeholder{color:var(--faint)}
.search button{border:0;border-radius:8px;background:var(--link);color:var(--on);width:38px;height:34px;cursor:pointer;display:flex;align-items:center;justify-content:center}
.ref h2{margin-top:34px}
.ref .card{margin-top:10px}
.ref .card p{margin:10px 0 0}
.ref pre{margin:10px 0 0;padding:14px 16px;overflow-x:auto;font:12.500px/1.55 var(--mono);color:var(--text);background:var(--tile);border:1px solid var(--line);border-radius:10px}
.ref .route{display:flex;gap:10px;align-items:center;font-family:var(--mono);font-size:14px}
.ref .route b{font-size:11.500px;font-weight:600;padding:3px 8px;border-radius:6px;background:var(--link);color:var(--on)}
.wide-code{display:block;overflow-wrap:anywhere;font-size:12.500px}
main{padding-top:24px;padding-bottom:56px;min-height:60vh}
main.lift{padding-top:0;margin-top:-52px;position:relative}
h1{font-size:20px;font-weight:500;color:var(--head);margin:4px 0 14px}
h2{font-size:15px;font-weight:500;color:var(--head);margin:28px 0 10px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow)}
.card h2{margin:0;padding:16px 18px;border-bottom:1px solid var(--line)}
dl,dd{margin:0}
.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:18px 0}
.stats>*{padding:0 22px;border-right:1px solid var(--line)}
.stats>*:last-child{border-right:0}
.pair>div{display:flex;gap:14px;align-items:flex-start;padding:6px 0 14px}
.pair>div+div{border-top:1px solid var(--line);padding:16px 0 4px}
.ico{color:var(--head);display:flex;padding-top:4px}
dt{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.03em}
.stats dd{font-size:15.500px;color:var(--head);font-variant-numeric:tabular-nums}
small{color:var(--muted);font-size:13px}
.chart svg{display:block;width:100%;height:84px;margin-top:8px}
.chart polyline{fill:none;stroke:var(--head);stroke-width:1.200;vector-effect:non-scaling-stroke}
.chart .aim{stroke:var(--edge);stroke-dasharray:3 3;vector-effect:non-scaling-stroke}
.axis{display:flex;justify-content:space-between;font-size:12px;color:var(--muted);margin-top:4px}
.cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;margin-top:20px;align-items:start}
.feed{list-style:none;margin:0;padding:0 18px}
.feed li{display:grid;grid-template-columns:48px minmax(0,.8fr) minmax(0,1.5fr) auto;gap:10px;align-items:center;padding:16px 0;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}
.feed li:last-child{border-bottom:0}
.feed li>div{display:flex;flex-direction:column;min-width:0}
.feed li span,.feed li small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tag{width:48px;height:48px;border-radius:10px;background:var(--tile);display:flex;align-items:center;justify-content:center;color:var(--muted)}
.amount{font-size:11.500px;font-weight:500;border:1px solid var(--edge);border-radius:6px;padding:4px 8px;white-space:nowrap;color:var(--head)}
.more{display:block;text-align:center;padding:14px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.05em;border-top:1px solid var(--line);background:var(--tile);border-radius:0 0 12px 12px}
.more:hover{color:var(--link);text-decoration:none}
.note{margin:0;padding:12px 18px;font-size:13px;color:var(--muted);border-top:1px solid var(--line)}
.pad{padding:18px;margin:0}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:12px 18px;border-bottom:1px solid var(--line);white-space:nowrap}
th{font-size:12.500px;font-weight:500;color:var(--head)}
tbody tr:last-child td{border-bottom:0}
tbody tr:hover{background:var(--row)}
.n{text-align:right}
.hash,code{font-family:var(--mono);font-size:13px}
code{overflow-wrap:anywhere;color:var(--text)}
.facts div{display:grid;grid-template-columns:240px minmax(0,1fr);gap:12px;padding:13px 18px;border-bottom:1px solid var(--line)}
.facts div:last-child{border-bottom:0}
.facts dt{padding-top:2px;text-transform:none;font-size:14px;letter-spacing:0}
.pages{display:flex;justify-content:space-between;margin:12px 2px}
.pages a{border:1px solid var(--line);border-radius:8px;padding:5px 12px;font-size:13px;background:var(--panel)}
.quiet{color:var(--muted)}
.plain{list-style:none;padding:0;margin:0}
.plain li{padding:4px 0}
footer{border-top:1px solid var(--line);background:var(--panel);color:var(--muted);font-size:13px}
footer .wrap{display:flex;gap:20px;flex-wrap:wrap;padding-top:20px;padding-bottom:28px}
footer span{margin-right:auto}
footer a{color:var(--muted)}
@media (max-width:1000px){.hero .wrap{grid-template-columns:minmax(0,1fr)}.promo{display:none}header .search{order:3;flex-basis:100%;max-width:none;margin:0 0 10px}header .wrap{flex-wrap:wrap;height:auto;padding-top:8px}.cols{grid-template-columns:minmax(0,1fr)}.stats{grid-template-columns:repeat(2,minmax(0,1fr))}.stats .pair:nth-child(2){border-right:0}.chart{grid-column:1/-1;border-top:1px solid var(--line);margin-top:14px;padding-top:16px}}
@media (max-width:720px){.wrap{padding:0 16px}header .wrap{height:auto;flex-wrap:wrap;gap:0;padding-top:10px}header nav{width:100%;margin:0 -6px;height:42px;gap:0;font-size:13px}header nav>a,.menu>button{padding:0 6px}.menu>button::after{margin-left:4px;width:5px;height:5px}.drop{right:auto;left:0}header nav>a:last-child{display:none}.stats{grid-template-columns:minmax(0,1fr)}.stats>*{border-right:0}.stats .pair+.pair{border-top:1px solid var(--line);padding-top:10px}.facts div{grid-template-columns:minmax(0,1fr);gap:2px}.feed li{grid-template-columns:48px minmax(0,1fr) auto}.feed .mid{display:none}.hero{padding:28px 0 84px}.top span:nth-child(2){display:none}}
`;
