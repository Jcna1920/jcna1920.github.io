#!/usr/bin/env node
/**
 * Discord 上架通知（無外部依賴，Node 18+）
 *
 * 比較「之前」與「之後」的角色資料，找出：
 *   1. 全新角色上架        → tag 雲香閣客倌🩸 ＋ 該角色所有平台的身分組
 *   2. 舊角色補上新平台連結 → 只 tag 新平台的身分組（新平台都沒有身分組時改 tag 雲香閣客倌🩸）
 * 其他修改（改錯字、改介紹、刪除、換圖…）一律不通知。
 *
 * 資料來源：
 *   - repo 內的 script.js（內建角色資料）
 *   - 後台發布的 published.js（公開站實際顯示的資料；published 模式會把它和 script.js 合併成「公開站視角」）
 *
 * 環境變數：
 *   DRY_RUN=1            只印出將送出的內容，絕不呼叫 Discord
 *   DISCORD_WEBHOOK_URL  Discord Webhook（只從環境變數讀取，不會印出）
 *   EVENT_NAME, BEFORE_SHA, AFTER_SHA, COMMIT_SHA, INPUT_DRY_RUN, REPO_ROOT
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.REPO_ROOT || path.resolve(HERE, "..", "..");
const CONFIG_PATH = process.env.NOTIFY_CONFIG || path.join(ROOT, ".github", "discord-notify-config.json");
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));

const ZERO_SHA = /^0+$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

/* ───────────── git helpers ───────────── */
function git(args, { allowFail = false } = {}) {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    if (allowFail) return null;
    throw e;
  }
}
function revExists(rev) {
  return !!rev && git(["rev-parse", "--verify", "--quiet", rev + "^{commit}"], { allowFail: true }) !== null;
}
function showFile(rev, file) {
  if (!rev) return null;
  return git(["show", `${rev}:${file}`], { allowFail: true });
}
function parentOf(rev) {
  const p = git(["rev-parse", "--verify", "--quiet", rev + "^1"], { allowFail: true });
  return p ? p.trim() : null;
}

/* ───────────── data extraction ───────────── */
/** 從 script.js 原始碼取出內建資料（只執行資料宣告區段，並拿掉會清空資料的 published 套用程式）。 */
export function extractSiteData(src) {
  if (src == null) return { CHARACTERS: [], WORKS: [], PLATFORMS: [] };
  const lines = src.split("\n");
  let start = lines.findIndex((l) => /^const PLATFORMS\b/.test(l));
  if (start < 0) start = lines.findIndex((l) => /^const (A|CHARACTERS)\b/.test(l));
  if (start < 0) throw new Error("script.js: 找不到角色資料開頭（const PLATFORMS / const CHARACTERS）");
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^const (NEWEST|PLATFORM_IDS|\$)\b/.test(l) || /document\.|location\./.test(l) || /^window\.__PUBLISHED_FAILED/.test(l)) { end = i; break; }
  }
  let code = lines.slice(start, end).join("\n").replace(/^.*window\.__applyPublished.*$/gm, "");
  code += "\n;({CHARACTERS: typeof CHARACTERS!=='undefined'?CHARACTERS:[], WORKS: typeof WORKS!=='undefined'?WORKS:[], PLATFORMS: typeof PLATFORMS!=='undefined'?PLATFORMS:[]})";
  const ctx = vm.createContext(Object.create(null));
  const out = vm.runInContext(code, ctx, { timeout: 5000 });
  return JSON.parse(JSON.stringify(out));
}

/** 解析後台 published.js（window.__PUBLISHED={...};）。 */
export function parsePublished(text) {
  if (text == null) return null;
  const t = String(text).trim();
  if (!t) return null;
  const i = t.indexOf("{");
  if (i < 0) throw new Error("published.js: 找不到 JSON");
  return JSON.parse(t.slice(i).replace(/;\s*$/, ""));
}

/* ── 合併規則對應 published-loader.js 的 build()（角色／世界觀部分） ── */
const isObj = (o) => o && typeof o === "object" && !Array.isArray(o);
const idxOf = (id, pre) => { const m = new RegExp("^" + pre + "-(\\d{3})$").exec(id || ""); return m ? +m[1] : -1; };
const isNewId = (id, pre) => typeof id === "string" && new RegExp("^" + pre + "-[A-Za-z0-9_-]{4,40}$").test(id) && idxOf(id, pre) < 0;
const NEW_W = /^w-[A-Za-z0-9_-]{4,40}$/, SLUG = /^[A-Za-z0-9_-]{1,40}$/;
function imgPath(v) {
  if (typeof v === "string" && /^media:[0-9a-f]{64}$/.test(v)) return config.mediaBaseUrl + v.slice(6);
  return v;
}
function clean(p) {
  const r = {};
  Object.keys(p).forEach((k) => { if (k !== "_id" && k !== "_order") r[k] = p[k]; });
  ["cover", "avatar", "image", "icon"].forEach((k) => { if (k in r) r[k] = imgPath(r[k]); });
  return r;
}
const pad3 = (i) => "c-" + String(i).padStart(3, "0");

/**
 * 回傳公開站實際會顯示的 { chars, works, allChars }。
 * published 為 null 時只用 script.js 內建資料。
 * allChars 包含「未開放」角色，用來判斷角色之前是否已存在。
 */
export function effectiveData(site, published) {
  const C = site.CHARACTERS || [], W = site.WORKS || [];
  if (!published) {
    const chars = C.map((c) => ({ ...c, _key: "n:" + c.name }));
    return { chars, works: W.map((w) => ({ ...w })), allChars: chars.map((c) => ({ _key: c._key, name: c.name })), plats: (site.PLATFORMS || []).map((p) => ({ ...p })) };
  }
  const P = published;
  if (!isObj(P) || !Array.isArray(P.worlds) || !Array.isArray(P.characters)) throw new Error("published.js 格式不正確");
  const byId = {}; W.forEach((w) => { byId[w.id] = w; });
  const seen = {}, vis = {}, works = [], wAlias = {}, rawIds = {};
  P.worlds.forEach((p) => { if (p && typeof p._id === "string") rawIds[p._id] = 1; });
  P.worlds.forEach((p) => {
    let id = p && (p._id || p.id); if (typeof id !== "string" || !id) return;
    if (NEW_W.test(id) && !byId[id] && typeof p.id === "string" && SLUG.test(p.id) && p.id !== id && !byId[p.id] && !rawIds[p.id] && !seen[p.id]) { wAlias[id] = p.id; id = p.id; }
    seen[id] = 1;
    const v = p.visibility; vis[id] = v;
    if (v === "hidden") return;
    const d = clean(p); d.id = id;
    if (v === "coming-soon") { works.push({ id, title: d.title || (byId[id] || {}).title, cover: d.cover, visibility: "coming-soon" }); return; }
    works.push(byId[id] ? { ...byId[id], ...d } : d);
  });
  W.forEach((w) => { if (!seen[w.id]) works.push(w); });

  const usedC = {}, usedNewC = {}, chars = [], allChars = [];
  P.characters.forEach((p) => {
    if (!p) return;
    let i = idxOf(p._id, "c");
    let key;
    if (i < 0) { if (!isNewId(p._id, "c") || usedNewC[p._id]) return; usedNewC[p._id] = 1; key = p._id; i = null; }
    else { if (usedC[i]) return; usedC[i] = 1; key = pad3(i); }
    const v = p.visibility;
    if (v === "hidden") return;
    const d = clean(p);
    if (typeof d.work === "string" && wAlias[d.work]) d.work = wAlias[d.work];
    allChars.push({ _key: key, name: d.name });
    if (v === "coming-soon") { chars.push({ name: d.name, avatar: d.avatar, work: d.work, links: [], visibility: "coming-soon", _key: key }); return; }
    const base = i != null ? C[i] : null;
    if (!Array.isArray(d.links)) d.links = base && base.links ? base.links : [];
    chars.push({ ...(base ? { ...base, ...d } : d), _key: key });
  });
  C.forEach((c, i) => { if (!usedC[i]) { chars.push({ ...c, _key: pad3(i) }); allChars.push({ _key: pad3(i), name: c.name }); } });
  const shown = chars.filter((c) => vis[c.work] !== "hidden" && vis[c.work] !== "coming-soon");

  // 平台資料（邀請碼 invite、贊助碼 sponsor、好友邀請連結 url、note）：對應 published-loader.js 的平台合併
  const PL = site.PLATFORMS || [];
  const usedP = {}, usedNewP = {};
  const plats = (Array.isArray(P.platforms) ? P.platforms : []).map((p) => {
    const id = p && p._id, i = idxOf(id, "p");
    if (i < 0) { if (!isNewId(id, "p") || usedNewP[id]) return null; usedNewP[id] = 1; return clean(p); }
    if (usedP[i]) return null; usedP[i] = 1;
    const d = clean(p), o = PL[i]; if (!o) return d;
    if (d.name && d.name !== o.name) d.title = d.name;
    delete d.name; // 原 name 是穩定別名
    return { ...o, ...d };
  }).filter(Boolean);
  PL.forEach((p, i) => { if (!usedP[i]) plats.push({ ...p }); });
  return { chars: shown, works, allChars, plats };
}

/* ───────────── platform matching ───────────── */
const normName = (s) => String(s || "").toLowerCase().replace(/[\s_\-·・｜|()（）:：]+/g, "");
const aliasIndex = new Map();
const hostIndex = [];
for (const p of config.platforms) {
  [p.key, p.label, ...(p.aliases || [])].forEach((a) => { const n = normName(a); if (n) aliasIndex.set(n, p); });
  (p.hosts || []).forEach((h) => hostIndex.push([h.toLowerCase(), p]));
}
function hostOf(url) { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } }
/** 回傳對應的平台設定（有 Discord 身分組），找不到回傳 null。先比平台名稱，再比網址網域。 */
export function matchPlatform(link) {
  const n = normName(link.platform);
  if (n && aliasIndex.has(n)) return aliasIndex.get(n);
  const h = hostOf(link.url);
  if (h) for (const [dom, p] of hostIndex) {
    if (dom.includes(".") ? (h === dom || h.endsWith("." + dom)) : h.includes(dom)) return p;
  }
  return null;
}
const isHttp = (u) => typeof u === "string" && /^https?:\/\//i.test(u.trim());
const isActiveLink = (l) => l && isHttp(l.url) && !/隱藏|下架|已退/.test(String(l.status || ""));
function platformIdOf(l) { const m = matchPlatform(l); return m ? "role:" + m.key : "name:" + normName(l.platform); }
function activeLinks(c) { return (Array.isArray(c.links) ? c.links : []).filter(isActiveLink); }
/** 網址正規化：去頭尾空白、去 #fragment、去結尾斜線、主機名小寫。只用來比較是否為同一個連結。 */
export function normUrl(u) {
  let s = String(u || "").trim();
  try {
    const x = new URL(s);
    x.hash = "";
    s = x.toString();
  } catch { s = s.replace(/#.*$/, ""); }
  return s.replace(/\/+$/, "");
}
function isPublicChar(c) { return !!c && c.visibility !== "coming-soon" && c.visibility !== "hidden" && !!c.name; }

/* ───────────── diff ───────────── */
export function detectChanges(before, after) {
  const events = [];
  const beforeByKey = new Map(), beforeByName = new Map();
  before.chars.forEach((c) => { if (c._key) beforeByKey.set(c._key, c); if (c.name && !beforeByName.has(c.name)) beforeByName.set(c.name, c); });
  const existedKeys = new Set((before.allChars || before.chars).map((c) => c._key).filter(Boolean));
  const existedNames = new Set((before.allChars || before.chars).map((c) => c.name).filter(Boolean));

  const afterNames = new Set(after.chars.map((c) => c.name).filter(Boolean));
  for (const c of after.chars) {
    if (!isPublicChar(c)) continue;
    let prev = (c._key && beforeByKey.get(c._key)) || null;
    if (!prev && c.name && beforeByName.has(c.name)) {
      const cand = beforeByName.get(c.name);
      // 以名稱對應時，避免把不同 _key 的同名角色混在一起
      if (!c._key || !cand._key || c._key === cand._key || c._key.startsWith("n:") || cand._key.startsWith("n:")) prev = cand;
    }
    if (!prev) {
      // 改名偵測（script.js 以名稱識別角色）：之前的某個角色已消失，且 full／code 與現在相同 → 視為同一角色改名，不當成新角色
      const renamed = before.chars.find((b) => b.name && b.name !== c.name && !afterNames.has(b.name)
        && ((c.full && c.full !== "無" && b.name === c.full) || (b.full && b.full !== "無" && c.name === b.full)
          || (c.code && b.code && c.code === b.code && c.work === b.work)));
      if (renamed) prev = renamed;
    }
    if (!prev || !isPublicChar(prev)) {
      const existedBefore = (c._key && existedKeys.has(c._key)) || (c.name && existedNames.has(c.name));
      const own = activeLinks(c);
      // 沒有任何平台連結的新角色不通知（例如多人角色卡裡的角色，連結放在世界觀頁）
      if (!own.length) continue;
      events.push({ type: "new", char: c, links: own, wasSoon: !!existedBefore });
      continue;
    }
    // 新連結＝之後有、之前沒有的有效網址（同一平台多出新版本連結也算，例如「張天佑｜The Heir」）
    const prevLinks = activeLinks(prev), afterLinks = activeLinks(c);
    const prevUrls = new Set(prevLinks.map((l) => normUrl(l.url)));
    const afterUrls = new Set(afterLinks.map((l) => normUrl(l.url)));
    const added = [], seenAdd = new Set();
    for (const l of afterLinks) {
      const n = normUrl(l.url);
      if (!prevUrls.has(n) && !seenAdd.has(n)) { added.push(l); seenAdd.add(n); }
    }
    // 同一平台若有舊網址消失（被換掉），新增的網址視為「修改網址」而不是新版本
    const removedByPid = {};
    for (const l of prevLinks) {
      const n = normUrl(l.url);
      if (!afterUrls.has(n)) { const pid = platformIdOf(l); removedByPid[pid] = (removedByPid[pid] || 0) + 1; }
    }
    const links = [];
    for (const l of added) {
      const pid = platformIdOf(l);
      if (removedByPid[pid] > 0) { removedByPid[pid]--; continue; }
      links.push(l);
    }
    if (links.length) {
      const prevPlatforms = new Set(prevLinks.map(platformIdOf));
      const versionOnly = links.every((l) => prevPlatforms.has(platformIdOf(l)));
      events.push({ type: "platform", char: c, links, versionOnly });
    }
  }
  // 新世界觀本身帶有平台連結（多人角色卡）→ 以世界觀名義發一則通知
  const beforeWorlds = new Set((before.works || []).map((w) => w.id).filter(Boolean));
  const beforeWorldTitles = new Set((before.works || []).map((w) => w.title).filter(Boolean));
  for (const w of after.works || []) {
    if (!w || !w.id || w.visibility === "coming-soon" || w.visibility === "hidden") continue;
    if (beforeWorlds.has(w.id) || (w.title && beforeWorldTitles.has(w.title))) continue;
    const links = activeLinks(w);
    if (links.length) events.push({ type: "world", work: w, char: w, links });
  }
  return events;
}

/* ───────────── message building ───────────── */
export function absoluteUrl(p) {
  if (!p || typeof p !== "string") return null;
  let u = p.trim();
  if (/^media:[0-9a-f]{64}$/.test(u)) u = config.mediaBaseUrl + u.slice(6);
  const enc = (s) => { try { return encodeURI(decodeURI(s)); } catch { return encodeURI(s); } };
  if (/^https:\/\//i.test(u)) return enc(u);
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return null;
  u = u.replace(/^\.?\//, "");
  return enc(config.siteUrl.replace(/\/?$/, "/") + u);
}
function workOf(c, data) {
  if (!c.work) return null;
  return data.works.find((w) => w.id === c.work || w._id === c.work) || null;
}
function trimText(s, n) {
  s = String(s || "").replace(/\r/g, "").trim();
  if (s.length <= n) return s;
  let cut = s.slice(0, n);
  const m = cut.match(/^[\s\S]*[。！？!?\n]/);
  if (m && m[0].length >= n * 0.5) cut = m[0];
  return cut.replace(/[\s，、。；：,]+$/, "") + "……";
}
function mdEscape(s) { return String(s || "").replace(/([\[\]\\])/g, "\\$1"); }
function linkLabel(l) {
  const m = matchPlatform(l);
  const base = m ? m.label : String(l.platform || "連結");
  return l.label ? `${base} — ${l.label}` : base;
}
function linkLine(l) {
  const url = String(l.url).trim().replace(/\(/g, "%28").replace(/\)/g, "%29");
  const note = l.status ? `（${l.status}）` : "";
  return `▸ [${mdEscape(linkLabel(l))}](${url})${note}`;
}

/* ───────────── 平台邀請碼／好友邀請連結 ───────────── */
function platformMetaFor(link, plats) {
  const want = new Set([normName(link.platform)].filter(Boolean));
  const m = matchPlatform(link);
  if (m) [m.key, m.label, ...(m.aliases || [])].forEach((a) => want.add(normName(a)));
  for (const p of plats || []) {
    const names = [p.name, p.title, p.sub].filter(Boolean).flatMap((x) => String(x).split(/[｜|·・\/]/).concat([String(x)]));
    if (names.some((n) => want.has(normName(n)))) return p;
    if (m && p.url && matchPlatform({ platform: "", url: p.url }) === m && !p.name) return p;
  }
  return null;
}
function mdUrl(u) { return String(u).trim().replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\s/g, "%20"); }
function codeText(s) { return String(s).replace(/`/g, "'").trim(); }

/** 產生「🎁 邀請碼／好友連結」區段；若公告中的平台都沒有邀請碼／贊助碼則回傳 null。 */
export function inviteSection(links, plats) {
  const entries = [], seen = new Set();
  for (const l of links) {
    const meta = platformMetaFor(l, plats);
    if (!meta) continue;
    const key = meta._id || meta.name || meta.title;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ link: l, meta });
  }
  if (!entries.some(({ meta }) => meta.invite || meta.sponsor)) return null;
  const m = (l) => matchPlatform(l);
  const lines = [];
  for (const { link, meta } of entries) {
    const label = m(link) ? m(link).label : String(link.platform || meta.title || meta.name || "平台");
    const bits = [];
    if (meta.url && isHttp(meta.url)) bits.push(`[好友邀請連結](${mdUrl(meta.url)})`);
    if (meta.invite) bits.push(`邀請碼：\`${codeText(meta.invite)}\``);
    if (meta.sponsor) bits.push(`贊助碼：\`${codeText(meta.sponsor)}\``);
    if (!bits.length) continue;
    lines.push(`▸ **${mdEscape(label)}**　${bits.join("　")}`);
    const note = meta.note && (typeof meta.note === "string" ? meta.note : meta.note.zh);
    if (note) lines.push(`　${note}`);
  }
  if (!lines.length) return null;
  return "**🎁 邀請碼／好友連結**\n" + lines.join("\n");
}

export function buildMessage(ev, after) {
  if (ev.type === "world") {
    const w = ev.work;
    const matched = [];
    for (const l of ev.links) { const m = matchPlatform(l); if (m && !matched.includes(m.id)) matched.push(m.id); }
    const roleIds = [...new Set([config.allRole.id, ...matched])];
    const parts = [];
    const tagline = w.hook || w.world || "";
    if (tagline) parts.push(trimText(tagline, 300));
    parts.push("**🎮 遊玩平台**\n" + ev.links.map(linkLine).join("\n"));
    const inv = inviteSection(ev.links, after.plats);
    if (inv) parts.push(inv);
    parts.push(`**🏠 創作者空間**\n▸ [${config.siteLinkText || "雨宮創作者空間"}](${config.siteUrl})`);
    const embed = {
      title: String(w.title || w.id).slice(0, 250),
      url: config.siteUrl,
      description: parts.join("\n\n").slice(0, 4000),
      color: parseInt(String(config.color).replace("#", ""), 16),
      footer: { text: config.footer },
    };
    const img = absoluteUrl(w.cover) || null;
    if (img) embed.image = { url: img };
    return {
      payload: {
        username: config.username,
        content: `${roleIds.map((id) => `<@&${id}>`).join(" ")} ✨ 新世界觀上架！`,
        allowed_mentions: { parse: [], roles: roleIds },
        embeds: [embed],
      },
      meta: { type: ev.type, name: w.title || w.id, roleIds, unmatchedPlatforms: [], image: img },
    };
  }
  const c = ev.char;
  const allId = config.allRole.id;
  const matched = [], unmatched = [];
  for (const l of ev.links) {
    const m = matchPlatform(l);
    if (m) { if (!matched.includes(m.id)) matched.push(m.id); }
    else if (!unmatched.includes(l.platform)) unmatched.push(l.platform);
  }

  let roleIds;
  if (ev.type === "new") roleIds = [allId, ...matched];
  else roleIds = matched.length ? [...matched] : [allId];
  if (ev.type === "platform" && config.pingAllOnPlatformUpdate && !roleIds.includes(allId)) roleIds = [allId, ...roleIds];
  roleIds = [...new Set(roleIds)];

  const header = ev.type === "new" ? "✨ 新角色上架！" : ev.versionOnly ? "🔔 新版本上架通知！" : "🔔 平台新上架通知！";
  const w = workOf(c, after);
  const workTitle = w && w.title ? String(w.title) : "";
  let title = String(c.name);
  if (c.full && c.full !== c.name) title += `｜${c.full}`;
  if (workTitle && !String(c.name).includes(workTitle)) title += `　《${workTitle}》`;
  title = title.slice(0, 250);

  const parts = [];
  const tagline = c.sum || c.intro || "";
  if (tagline) parts.push(trimText(tagline, 300));
  if (ev.links.length) {
    const h = ev.type === "new" ? "**🎮 遊玩平台**" : ev.versionOnly ? "**🆕 新上架版本**" : "**🆕 新上架平台**";
    parts.push(h + "\n" + ev.links.map(linkLine).join("\n"));
  } else if (ev.type === "new") {
    parts.push("**🎮 遊玩平台**\n▸ 準備中");
  }
  const inv = ev.links.length ? inviteSection(ev.links, after.plats) : null;
  if (inv) parts.push(inv);
  // 最後一定放個人網頁
  parts.push(`**🏠 創作者空間**\n▸ [${config.siteLinkText || "雨宮創作者空間"}](${config.siteUrl})`);

  const embed = {
    title,
    url: config.siteUrl,
    description: parts.join("\n\n").slice(0, 4000),
    color: parseInt(String(config.color).replace("#", ""), 16),
    footer: { text: config.footer },
  };
  // 一律使用大圖 image（封面含標題字），不用 thumbnail
  const img = absoluteUrl(c.avatar) || absoluteUrl(c.cover) || (w && absoluteUrl(w.cover)) || null;
  if (img) embed.image = { url: img };

  return {
    payload: {
      username: config.username,
      content: `${roleIds.map((id) => `<@&${id}>`).join(" ")} ${header}`,
      allowed_mentions: { parse: [], roles: roleIds },
      embeds: [embed],
    },
    meta: { type: ev.type, name: c.name, roleIds, unmatchedPlatforms: unmatched, image: img },
  };
}

/* ───────────── state loading ───────────── */
function loadGitState(rev, published) {
  const src = rev ? showFile(rev, "script.js") : null;
  return effectiveData(extractSiteData(src), published);
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { "cache-control": "no-cache" } });
  if (!res.ok) throw new Error(`下載失敗 ${res.status} ${url}`);
  return await res.text();
}

/* ───────────── main ───────────── */
function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s.startsWith("--")) { const k = s.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true"; a[k] = v; }
  }
  return a;
}
const truthy = (v) => /^(1|true|yes)$/i.test(String(v ?? ""));

async function sendAll(messages, dryRun) {
  const webhook = process.env.DISCORD_WEBHOOK_URL || "";
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (dryRun) {
      log(`\n───── [DRY RUN] 通知 ${i + 1}/${messages.length}（${m.meta.type === "new" ? "全新角色" : m.meta.type === "world" ? "新世界觀" : "補上新平台"}：${m.meta.name}）─────`);
      log(JSON.stringify(m.payload, null, 2));
      if (m.meta.unmatchedPlatforms.length) log(`（沒有對應 Discord 身分組的平台：${m.meta.unmatchedPlatforms.join("、")}）`);
      continue;
    }
    if (!webhook) throw new Error("缺少 DISCORD_WEBHOOK_URL");
    const url = webhook + (webhook.includes("?") ? "&" : "?") + "wait=true";
    let ok = false;
    for (let attempt = 0; attempt < 4 && !ok; attempt++) {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(m.payload) });
      if (res.status === 429) { const j = await res.json().catch(() => ({})); await sleep(Math.ceil((j.retry_after || 2) * 1000) + 250); continue; }
      if (!res.ok) throw new Error(`Discord 回應 ${res.status}（${m.meta.name}）`);
      ok = true;
      log(`已送出：${m.meta.name}`);
    }
    if (!ok) throw new Error(`Discord 持續限流，未送出：${m.meta.name}`);
    if (i < messages.length - 1) await sleep(config.postDelayMs || 1200);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const eventName = args.event || process.env.EVENT_NAME || "local";
  let dryRun = truthy(process.env.DRY_RUN);
  if (eventName === "workflow_dispatch") {
    const v = args["dry-run"] ?? process.env.INPUT_DRY_RUN;
    dryRun = dryRun || String(v).toLowerCase() !== "false"; // 手動執行預設 dry-run
  }
  if (args["dry-run"] === "true") dryRun = true;
  // 安全鎖：在 GitHub Actions 以外的環境執行時，除非明確加上 --send，一律 dry-run，避免誤發到 Discord
  if (!process.env.GITHUB_ACTIONS && args.send !== "true") dryRun = true;

  let before, after, desc;

  if (args.mode === "published") {
    // 後台發布資料模式：比較前一份 published 快照與目前線上的 published.js
    const beforeFile = args["before-published"];
    const beforeText = beforeFile && fs.existsSync(beforeFile) ? fs.readFileSync(beforeFile, "utf8") : null;
    const afterText = args["after-published"] ? fs.readFileSync(args["after-published"], "utf8") : await fetchText(config.publishedDataUrl);
    if (args["save-after"]) fs.writeFileSync(args["save-after"], afterText);
    if (beforeText == null || !beforeText.trim()) { log("沒有前一份後台發布快照：這次只建立基準，不發送通知。"); return; }
    const bp = parsePublished(beforeText), ap = parsePublished(afterText);
    if (JSON.stringify(bp) === JSON.stringify(ap)) { log("後台發布資料沒有變更。"); return; }
    const rev = args.rev || "HEAD";
    before = loadGitState(rev, bp);
    after = loadGitState(rev, ap);
    desc = `後台發布資料 snapshot ${bp.snapshot}/rev ${bp.rev} → snapshot ${ap.snapshot}/rev ${ap.rev}`;
  } else {
    // git 模式：比較 before 與 after 兩個 commit 的 script.js
    let afterRev, beforeRev;
    if (args.after || args.before) {
      afterRev = args.after || "HEAD";
      beforeRev = args.before || parentOf(afterRev);
    } else if (eventName === "workflow_dispatch") {
      afterRev = (args.commit || process.env.COMMIT_SHA || "").trim() || "HEAD";
      if (!revExists(afterRev)) throw new Error(`找不到 commit：${afterRev}`);
      beforeRev = parentOf(afterRev);
    } else {
      afterRev = (process.env.AFTER_SHA || "HEAD").trim();
      beforeRev = (process.env.BEFORE_SHA || "").trim();
      if (!beforeRev || ZERO_SHA.test(beforeRev)) beforeRev = parentOf(afterRev);
      else if (!revExists(beforeRev)) { log(`找不到 before commit ${beforeRev}，改用前一個 commit。`); beforeRev = parentOf(afterRev); }
    }
    desc = `${beforeRev || "(無)"} → ${afterRev}`;
    if (beforeRev && !args.force) {
      const changed = git(["diff", "--name-only", beforeRev, afterRev], { allowFail: true });
      if (changed !== null && !changed.split("\n").includes("script.js")) { log(`script.js 沒有變更（${desc}），不檢查。`); return; }
    }
    before = loadGitState(beforeRev, null);
    after = loadGitState(afterRev, null);
  }

  log(`比較範圍：${desc}`);
  const events = detectChanges(before, after);
  if (!events.length) { log("沒有新角色或新平台連結，不發送通知。"); return; }
  const messages = events.map((ev) => buildMessage(ev, after));
  // 延遲發送：等網站部署完成，並確認附圖可以讀取，避免 Discord 抓不到圖
  const sendDelay = Number(config.sendDelayMs || 0);
  if (sendDelay > 0) {
    log(`等待 ${Math.round(sendDelay / 1000)} 秒後再發送，讓網站先完成部署。${dryRun ? "（DRY RUN：不等待）" : ""}`);
    if (!dryRun) await sleep(sendDelay);
  }
  const imgMax = Number(config.imageWaitMaxMs || 0);
  const imgs = [...new Set(messages.map((m) => m.meta.image).filter(Boolean))];
  if (!dryRun && imgMax > 0 && imgs.length) {
    const deadline = Date.now() + imgMax;
    for (const u of imgs) {
      for (;;) {
        let ok = false;
        try {
          const r = await fetch(u + (u.includes("?") ? "&" : "?") + "t=" + Date.now(), { method: "GET", headers: { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)", "cache-control": "no-cache" } });
          ok = r.ok && /^image\//i.test(r.headers.get("content-type") || "");
        } catch {}
        if (ok) { log(`附圖可讀取：${u}`); break; }
        if (Date.now() >= deadline) { log(`附圖仍無法讀取，照常送出：${u}`); break; }
        log(`附圖尚未可讀取，15 秒後再檢查：${u}`);
        await sleep(15000);
      }
    }
  }
  log(`偵測到 ${messages.length} 則通知。${dryRun ? "（DRY RUN：不會送到 Discord）" : ""}`);
  await sendAll(messages, dryRun);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch((e) => { console.error("錯誤：" + (e && e.message ? e.message : e)); process.exit(1); });
