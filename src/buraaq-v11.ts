// Buraaq v1.1 overlay: Command Center, One Prompt Many Minds, Auto Router,
// Workspaces, Workflow Templates, Split Compare, Share Intake, Roman Urdu
// command bar, Session Guardian, Theme Studio.
// Self-initializing; only uses existing Tauri commands get_manager_state,
// switch_account and send_direct_message. Buraaq-only prefs live in
// localStorage under buraaq_v11_* keys. App defaults are never touched.
import { invoke } from "@tauri-apps/api/core";
import type { AccountRecord, ManagerSnapshot } from "./types";
import "./buraaq-v11.css";

type TabId =
  | "center"
  | "minds"
  | "router"
  | "workspaces"
  | "templates"
  | "split"
  | "share"
  | "guardian"
  | "shield"
  | "theme";

const TABS: { id: TabId; label: string }[] = [
  { id: "center", label: "Command Center" },
  { id: "minds", label: "Many Minds" },
  { id: "router", label: "Auto Router" },
  { id: "workspaces", label: "Workspaces" },
  { id: "templates", label: "Templates" },
  { id: "split", label: "Split View" },
  { id: "share", label: "Share Intake" },
  { id: "guardian", label: "Session Guardian" },
  { id: "shield", label: "IP Shield" },
  { id: "theme", label: "Theme Studio" },
];

const WORKSPACES = ["Personal", "Videos", "Shop", "Research"] as const;
type Workspace = (typeof WORKSPACES)[number];

const THEMES: Record<string, { label: string; accent: string; accent2: string }> = {
  royal: { label: "Royal Gold", accent: "#d4af37", accent2: "#8a6d1f" },
  midnight: { label: "Midnight Blue", accent: "#4f8cff", accent2: "#1d3f7a" },
  emerald: { label: "Emerald", accent: "#2ecc8f", accent2: "#14664a" },
};

const LS = {
  workspaces: "buraaq_v11_workspaces",
  theme: "buraaq_v11_theme",
  accent: "buraaq_v11_accent",
  templateUse: "buraaq_v11_template_use",
  guardianSeen: "buraaq_v11_guardian_last_seen",
};

function lsGet<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function lsSet(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full/blocked: feature still works for this session */
  }
}

let snapshot: ManagerSnapshot | null = null;
let snapshotError = "";
let panelOpen = false;
let activeTab: TabId = "center";
let workspaceFilter: string = "All";
let workspaceMap: Record<string, Workspace> = lsGet(LS.workspaces, {});
let themeName: string = lsGet(LS.theme, "royal");
let customAccent: string = lsGet(LS.accent, "");
let templateUse: Record<string, number> = lsGet(LS.templateUse, {});

// Drafts kept outside the DOM so polling re-renders never eat typed text.
let mindsPrompt = "";
let mindsSelected = new Set<string>();
interface MindResult {
  key: string;
  label: string;
  status: "sending" | "sent" | "error";
  reply: string;
  error: string;
  atMs: number;
}
let mindResults: MindResult[] = [];
let mindFinalKey = "";
let routerTask = "";
let routerCategory = "Chat";
let routerPickKey = "";
let routerReasons: string[] = [];
let splitA = "";
let splitB = "";
let shareText = "";
let shareFileName = "";
let shareAccountKey = "";
let templateId = "video";
let templateFields: Record<string, string> = {};
let templateAccountKey = "";
let commandText = "";

const keyOf = (a: AccountRecord): string => `${a.providerId}::${a.uuid}`;
const isLoggedIn = (a: AccountRecord): boolean => a.authState === "authenticated";
const quota = (a: AccountRecord): number | null =>
  typeof a.quotaPercent === "number" ? Math.max(0, Math.min(100, a.quotaPercent)) : null;

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function providerName(a: AccountRecord): string {
  const p = snapshot?.providers.find((x) => x.id === a.providerId);
  return p?.name || a.providerId;
}
function accountLabel(a: AccountRecord): string {
  const alias = (a.alias || "").trim();
  return alias ? `${providerName(a)} · ${alias}` : providerName(a);
}
function accounts(): AccountRecord[] {
  return snapshot?.accounts ?? [];
}
function findAccount(key: string): AccountRecord | undefined {
  return accounts().find((a) => keyOf(a) === key);
}
function bestAccount(): AccountRecord | undefined {
  const logged = accounts().filter(isLoggedIn);
  if (!logged.length) return undefined;
  return [...logged].sort((x, y) => (quota(y) ?? -1) - (quota(x) ?? -1))[0];
}
function quotaLine(a: AccountRecord): string {
  const parts: string[] = [];
  const q = quota(a);
  if (q !== null) parts.push(`${Math.round(q)}% quota left`);
  if (a.quotaText?.trim()) parts.push(a.quotaText.trim());
  const d = a.quotaDetail;
  if (d) {
    const detail = [d.planLabel, d.planValue, d.planSubtext, d.extraLabel, d.extraValue, d.extraSubtext]
      .filter((x): x is string => Boolean(x && x.trim()))
      .join(" · ");
    if (detail) parts.push(detail);
  }
  return parts.join(" — ") || "Quota not reported yet";
}
function authLabel(a: AccountRecord): string {
  if (a.authState === "authenticated") return "Logged in";
  if (a.authState === "logged_out") return "Logged out";
  return "Login state unknown";
}

interface GuardianWarning {
  key: string;
  label: string;
  level: "expired" | "expiring" | "login";
  text: string;
}
function guardianWarnings(): GuardianWarning[] {
  const now = Date.now();
  const out: GuardianWarning[] = [];
  for (const a of accounts()) {
    const label = accountLabel(a);
    if (a.authState === "logged_out") {
      out.push({ key: keyOf(a), label, level: "login", text: "Needs login — session is logged out." });
    } else if (a.cookieExpiresAtMs) {
      const days = (a.cookieExpiresAtMs - now) / 86_400_000;
      if (days < 0) {
        out.push({
          key: keyOf(a),
          label,
          level: "expired",
          text: `Cookie expired ${new Date(a.cookieExpiresAtMs).toLocaleDateString()}. Open the account and log in again.`,
        });
      } else if (days < 7) {
        out.push({
          key: keyOf(a),
          label,
          level: "expiring",
          text: `Cookie expires in ${Math.max(0, Math.ceil(days))} day(s) (${new Date(a.cookieExpiresAtMs).toLocaleDateString()}). Open it soon to refresh the session.`,
        });
      }
    }
  }
  return out;
}

// ---------- DOM shell ----------
let root: HTMLDivElement;
let fabBadge: HTMLSpanElement;
let panelEl: HTMLDivElement;
let contentEl: HTMLDivElement;
let toastEl: HTMLDivElement;
let toastTimer = 0;

function toast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.classList.add("bq-show");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove("bq-show"), 4200);
}

async function copyText(text: string, okMsg: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    toast(ok ? okMsg : "Copy failed — select and copy manually.");
  }
}

async function refreshSnapshot(): Promise<void> {
  try {
    snapshot = await invoke<ManagerSnapshot>("get_manager_state");
    snapshotError = "";
  } catch (err) {
    snapshotError = String(err);
  }
  updateBadge();
  if (panelOpen) {
    const ae = document.activeElement;
    const typing =
      ae instanceof HTMLElement &&
      panelEl.contains(ae) &&
      (ae.tagName === "TEXTAREA" || ae.tagName === "INPUT" || ae.tagName === "SELECT");
    if (!typing) renderContent();
  }
}

function updateBadge(): void {
  const n = guardianWarnings().length;
  fabBadge.textContent = n ? String(n) : "";
  fabBadge.style.display = n ? "flex" : "none";
}

async function openAccount(a: AccountRecord): Promise<void> {
  try {
    snapshot = await invoke<ManagerSnapshot>("switch_account", {
      providerId: a.providerId,
      uuid: a.uuid,
    });
    toast(`Opened ${accountLabel(a)}`);
    setPanel(false);
  } catch (err) {
    toast(`Could not open ${accountLabel(a)}: ${String(err)}`);
  }
  updateBadge();
}

/** Last assistant reply text Buraaq can actually see for an account, if any. */
function latestReply(a: AccountRecord): { text: string; atMs: number } | null {
  const chats = snapshot?.cueDirectChats ?? [];
  const chat = chats.find(
    (c) => (c.providerId ?? "cue") === a.providerId && c.accountUuid === a.uuid,
  );
  if (!chat) return null;
  const assistants = chat.messages.filter((m) => m.role === "assistant" && m.content.trim());
  const last = assistants[assistants.length - 1];
  return last ? { text: last.content, atMs: last.createdAtMs } : null;
}

async function sendToAccount(
  a: AccountRecord,
  content: string,
): Promise<{ reply: string }> {
  const before = latestReply(a);
  snapshot = await invoke<ManagerSnapshot>("send_direct_message", {
    providerId: a.providerId,
    uuid: a.uuid,
    content,
  });
  const after = latestReply(a);
  const fresh =
    after && (!before || after.atMs > before.atMs || after.text !== before.text)
      ? after.text
      : "";
  return { reply: fresh };
}

// ---------- 1. Command Center (+ 4. workspace filter) ----------
function accountCard(a: AccountRecord, index: number): string {
  const q = quota(a);
  const ws = workspaceMap[keyOf(a)] ?? "";
  const active =
    snapshot?.activeAccount?.providerId === a.providerId &&
    snapshot?.activeAccount?.uuid === a.uuid;
  return `<div class="bq-card">
    <div class="bq-card-head">
      <span class="bq-num">#${index + 1}</span>
      <strong>${esc(accountLabel(a))}</strong>
      ${active ? '<span class="bq-chip bq-chip-on">Active</span>' : ""}
      <span class="bq-chip ${isLoggedIn(a) ? "bq-chip-ok" : "bq-chip-warn"}">${esc(authLabel(a))}</span>
    </div>
    <div class="bq-quota-track"><div class="bq-quota-fill ${q !== null && q <= 15 ? "bq-low" : ""}" style="width:${q ?? 0}%"></div></div>
    <div class="bq-muted">${esc(quotaLine(a))}</div>
    <div class="bq-row">
      <button class="bq-btn bq-btn-accent" data-action="open" data-key="${esc(keyOf(a))}">Open</button>
      <label class="bq-muted">Workspace
        <select data-action-change="assign-ws" data-key="${esc(keyOf(a))}">
          <option value="">Unassigned</option>
          ${WORKSPACES.map((w) => `<option value="${w}" ${ws === w ? "selected" : ""}>${w}</option>`).join("")}
        </select>
      </label>
    </div>
  </div>`;
}

function renderCenter(): string {
  const all = accounts();
  const filters = ["All", ...WORKSPACES, "Unassigned"];
  const shown = all.filter((a) => {
    if (workspaceFilter === "All") return true;
    if (workspaceFilter === "Unassigned") return !workspaceMap[keyOf(a)];
    return workspaceMap[keyOf(a)] === workspaceFilter;
  });
  const best = bestAccount();
  return `
    <div class="bq-row bq-wrap">
      <button class="bq-btn bq-btn-accent" data-action="best" ${best ? "" : "disabled"}>
        Best account${best ? `: ${esc(accountLabel(best))}` : " (none logged in)"}
      </button>
      <button class="bq-btn" data-action="refresh">Refresh</button>
      <span class="bq-muted">${all.length} account(s), ${all.filter(isLoggedIn).length} logged in. Account numbers (#1, #2…) match the voice/text command bar.</span>
    </div>
    <div class="bq-row bq-wrap">
      ${filters.map((f) => `<button class="bq-chip-btn ${workspaceFilter === f ? "bq-chip-on" : ""}" data-action="ws-filter" data-ws="${f}">${f}</button>`).join("")}
    </div>
    ${shown.length ? `<div class="bq-grid">${shown.map((a) => accountCard(a, all.indexOf(a))).join("")}</div>`
      : `<p class="bq-muted">No accounts ${workspaceFilter === "All" ? "yet. Add one in the main Buraaq screen." : `in ${esc(workspaceFilter)}. Assign accounts from their cards or the Workspaces tab.`}</p>`}`;
}

// ---------- 2. One Prompt Many Minds ----------
function renderMinds(): string {
  const logged = accounts().filter(isLoggedIn);
  return `
    <p class="bq-muted">Send one prompt to several logged-in accounts, one after another. Replies appear in each account's own chat; when Buraaq can read a fresh reply it is shown on the card, otherwise the card shows the sent/error status with an Open button. Nothing here is invented.</p>
    <textarea class="bq-textarea" data-draft="mindsPrompt" rows="4" placeholder="Write one prompt for all selected accounts…">${esc(mindsPrompt)}</textarea>
    <div class="bq-row bq-wrap">
      ${logged.length ? logged.map((a) => `
        <label class="bq-check"><input type="checkbox" data-action-change="minds-toggle" data-key="${esc(keyOf(a))}" ${mindsSelected.has(keyOf(a)) ? "checked" : ""}/> ${esc(accountLabel(a))}</label>`).join("")
        : '<span class="bq-muted">No logged-in accounts available.</span>'}
    </div>
    <div class="bq-row">
      <button class="bq-btn bq-btn-accent" data-action="minds-send">Send to selected</button>
      <button class="bq-btn" data-action="minds-refresh">Refresh replies</button>
      ${mindFinalKey ? '<button class="bq-btn" data-action="minds-copy-final">Copy final answer</button>' : ""}
    </div>
    ${mindResults.length ? `<div class="bq-grid">${mindResults.map((r) => `
      <div class="bq-card ${mindFinalKey === r.key ? "bq-card-final" : ""}">
        <div class="bq-card-head"><strong>${esc(r.label)}</strong>
          <span class="bq-chip ${r.status === "error" ? "bq-chip-warn" : "bq-chip-ok"}">${r.status}</span>
          ${mindFinalKey === r.key ? '<span class="bq-chip bq-chip-on">Final</span>' : ""}</div>
        ${r.reply ? `<div class="bq-reply">${esc(r.reply)}</div>`
          : r.status === "error" ? `<div class="bq-muted">${esc(r.error)}</div>`
          : `<div class="bq-muted">Sent. The reply lives in this account's chat — open it to read, or press Refresh replies after a moment.</div>`}
        <div class="bq-row">
          <button class="bq-btn" data-action="open" data-key="${esc(r.key)}">Open chat</button>
          ${r.reply ? `<button class="bq-btn" data-action="minds-pick" data-key="${esc(r.key)}">Pick as final</button>
          <button class="bq-btn" data-action="minds-copy" data-key="${esc(r.key)}">Copy</button>` : ""}
        </div>
      </div>`).join("")}</div>` : ""}`;
}

async function mindsSend(): Promise<void> {
  const prompt = mindsPrompt.trim();
  if (!prompt) return toast("Write a prompt first.");
  const targets = accounts().filter((a) => mindsSelected.has(keyOf(a)) && isLoggedIn(a));
  if (!targets.length) return toast("Select at least one logged-in account.");
  mindResults = targets.map((a) => ({
    key: keyOf(a), label: accountLabel(a), status: "sending" as const, reply: "", error: "", atMs: Date.now(),
  }));
  mindFinalKey = "";
  renderContent();
  for (const a of targets) {
    const card = mindResults.find((r) => r.key === keyOf(a));
    try {
      const { reply } = await sendToAccount(a, prompt);
      if (card) { card.status = "sent"; card.reply = reply; }
    } catch (err) {
      if (card) { card.status = "error"; card.error = String(err); }
    }
    renderContent();
  }
  toast("Many Minds send finished. Check each card.");
}

// ---------- 3. Auto Router ----------
const ROUTER_HINTS: Record<string, string[]> = {
  Chat: [],
  Research: ["perplexity", "gemini", "chatgpt", "claude", "grok", "deepseek"],
  Video: ["video", "veo", "kling", "runway", "higgsfield", "pika", "luma", "sora", "flow"],
  Code: ["code", "chatgpt", "claude", "gemini", "deepseek", "cursor", "copilot", "qwen"],
  Story: ["claude", "chatgpt", "gemini", "deepseek"],
};

function routerRecommend(): void {
  const hints = ROUTER_HINTS[routerCategory] ?? [];
  const scored = accounts().map((a) => {
    const reasons: string[] = [];
    let score = 0;
    if (isLoggedIn(a)) { score += 40; reasons.push("logged in (+40)"); }
    else reasons.push("not logged in (skipped unless nothing else)");
    const q = quota(a);
    if (q !== null) { score += q * 0.5; reasons.push(`${Math.round(q)}% quota left (+${Math.round(q * 0.5)})`); }
    else { score += 10; reasons.push("quota unknown (+10)"); }
    const hay = `${a.providerId} ${providerName(a)}`.toLowerCase();
    if (hints.some((h) => hay.includes(h))) {
      score += 20;
      reasons.push(`provider suits ${routerCategory} work (+20)`);
    }
    if (!isLoggedIn(a)) score -= 100;
    return { a, score, reasons };
  }).sort((x, y) => y.score - x.score);
  const top = scored[0];
  if (!top) { routerPickKey = ""; routerReasons = ["No accounts available."]; return; }
  routerPickKey = keyOf(top.a);
  routerReasons = [
    `Recommended: ${accountLabel(top.a)} (score ${Math.round(top.score)})`,
    ...top.reasons,
    ...scored.slice(1, 4).map((s) => `Runner-up: ${accountLabel(s.a)} (score ${Math.round(s.score)})`),
  ];
}

function renderRouter(): string {
  const pick = routerPickKey ? findAccount(routerPickKey) : undefined;
  return `
    <p class="bq-muted">Describe the task, pick a category, and Buraaq recommends the best account by login state, remaining quota, and provider fit. It recommends — you tap Open.</p>
    <textarea class="bq-textarea" data-draft="routerTask" rows="3" placeholder="e.g. 30 second funny cat video script with hook…">${esc(routerTask)}</textarea>
    <div class="bq-row">
      <label>Category
        <select data-action-change="router-category">
          ${Object.keys(ROUTER_HINTS).map((c) => `<option ${routerCategory === c ? "selected" : ""}>${c}</option>`).join("")}
        </select>
      </label>
      <button class="bq-btn bq-btn-accent" data-action="router-run">Recommend account</button>
    </div>
    ${routerReasons.length ? `<div class="bq-card">
      ${routerReasons.map((r) => `<div>${esc(r)}</div>`).join("")}
      ${pick ? `<div class="bq-row">
        <button class="bq-btn bq-btn-accent" data-action="open" data-key="${esc(keyOf(pick))}">Open ${esc(accountLabel(pick))}</button>
        <button class="bq-btn" data-action="router-copy">Copy task prompt</button>
        <button class="bq-btn" data-action="router-send" data-key="${esc(keyOf(pick))}">Send task to it</button>
      </div>` : ""}
    </div>` : ""}`;
}

// ---------- 4. Workspaces ----------
function renderWorkspaces(): string {
  const all = accounts();
  return `
    <p class="bq-muted">Group accounts by the work they do. Assignments are saved on this device only (localStorage) and filter the Command Center. They never change account settings.</p>
    <div class="bq-row bq-wrap">
      ${WORKSPACES.map((w) => `<span class="bq-chip">${w}: ${all.filter((a) => workspaceMap[keyOf(a)] === w).length}</span>`).join("")}
      <span class="bq-chip">Unassigned: ${all.filter((a) => !workspaceMap[keyOf(a)]).length}</span>
    </div>
    ${all.length ? all.map((a, i) => `
      <div class="bq-row bq-list-row">
        <span class="bq-num">#${i + 1}</span><strong>${esc(accountLabel(a))}</strong>
        <span class="bq-muted">${esc(authLabel(a))}</span>
        <select data-action-change="assign-ws" data-key="${esc(keyOf(a))}">
          <option value="">Unassigned</option>
          ${WORKSPACES.map((w) => `<option value="${w}" ${workspaceMap[keyOf(a)] === w ? "selected" : ""}>${w}</option>`).join("")}
        </select>
        <button class="bq-btn" data-action="ws-goto" data-ws="${esc(workspaceMap[keyOf(a)] ?? "Unassigned")}">View in Center</button>
      </div>`).join("")
      : '<p class="bq-muted">No accounts yet.</p>'}`;
}

// ---------- 5. Workflow Templates ----------
interface TemplateDef {
  id: string;
  label: string;
  fields: { id: string; label: string; placeholder: string }[];
  build: (f: Record<string, string>) => string;
}
const TEMPLATES: TemplateDef[] = [
  {
    id: "video",
    label: "Video Script",
    fields: [
      { id: "topic", label: "Topic", placeholder: "e.g. a cat who thinks he is a lion" },
      { id: "length", label: "Length", placeholder: "e.g. 45 seconds" },
      { id: "tone", label: "Tone", placeholder: "e.g. funny, emotional ending" },
      { id: "language", label: "Language", placeholder: "e.g. Roman Urdu" },
    ],
    build: (f) =>
      `Write a complete video script.\nTopic: ${f.topic || "(not set)"}\nLength: ${f.length || "45 seconds"}\nTone: ${f.tone || "engaging"}\nLanguage: ${f.language || "English"}\nStructure: 1) A strong hook in the first 3 seconds. 2) Short scenes with visual description, camera angle, lighting and exact dialogue for each scene. 3) A surprising or emotional ending that makes viewers comment. Keep characters consistent across scenes and describe them once at the top.`,
  },
  {
    id: "research",
    label: "Research",
    fields: [
      { id: "question", label: "Question", placeholder: "e.g. best free AI video tools in 2026" },
      { id: "depth", label: "Depth", placeholder: "e.g. quick answer / detailed with sources" },
      { id: "output", label: "Output format", placeholder: "e.g. bullet list with pros and cons" },
    ],
    build: (f) =>
      `Research this question carefully: ${f.question || "(not set)"}\nDepth: ${f.depth || "detailed"}\nOutput format: ${f.output || "clear headings with bullet points"}\nSeparate confirmed facts from opinions. If something is uncertain or may be outdated, say so plainly instead of guessing. End with a short practical recommendation.`,
  },
  {
    id: "story",
    label: "Story Writing",
    fields: [
      { id: "idea", label: "Story idea", placeholder: "e.g. a poor boy finds a magic lamp in Lahore" },
      { id: "genre", label: "Genre", placeholder: "e.g. suspense, comedy, drama" },
      { id: "length", label: "Length", placeholder: "e.g. 90 seconds narration / 800 words" },
      { id: "language", label: "Language", placeholder: "e.g. Roman Urdu" },
    ],
    build: (f) =>
      `Write a story.\nIdea: ${f.idea || "(not set)"}\nGenre: ${f.genre || "drama"}\nLength: ${f.length || "800 words"}\nLanguage: ${f.language || "English"}\nStart with a hook, keep one clear main character, build tension scene by scene, and end with a twist or emotional payoff. Use simple, natural wording.`,
  },
  {
    id: "code",
    label: "Code Review",
    fields: [
      { id: "goal", label: "What the code should do", placeholder: "e.g. login screen with OTP" },
      { id: "stack", label: "Language / stack", placeholder: "e.g. Kotlin Android, TypeScript" },
      { id: "code", label: "Code or problem", placeholder: "Paste the code or describe the bug…" },
    ],
    build: (f) =>
      `Review this code like a senior developer.\nGoal: ${f.goal || "(not set)"}\nStack: ${f.stack || "(not set)"}\nCode / problem:\n${f.code || "(paste code here)"}\nCheck: bugs, crashes, security problems, performance, and readability. List problems by severity with the exact fix for each, then give the corrected code. Do not invent APIs that do not exist.`,
  },
];

function currentTemplate(): TemplateDef {
  return TEMPLATES.find((t) => t.id === templateId) ?? TEMPLATES[0];
}
function templatePrompt(): string {
  return currentTemplate().build(templateFields);
}

function renderTemplates(): string {
  const t = currentTemplate();
  const logged = accounts().filter(isLoggedIn);
  return `
    <div class="bq-row bq-wrap">
      ${TEMPLATES.map((x) => `<button class="bq-chip-btn ${x.id === templateId ? "bq-chip-on" : ""}" data-action="tpl-pick" data-id="${x.id}">${x.label}${templateUse[x.id] ? ` (${templateUse[x.id]}×)` : ""}</button>`).join("")}
    </div>
    ${t.fields.map((f) => `
      <label class="bq-field">${f.label}
        ${f.id === "code"
          ? `<textarea class="bq-textarea" rows="5" data-tpl-field="${f.id}" placeholder="${esc(f.placeholder)}">${esc(templateFields[f.id] ?? "")}</textarea>`
          : `<input class="bq-input" data-tpl-field="${f.id}" placeholder="${esc(f.placeholder)}" value="${esc(templateFields[f.id] ?? "")}"/>`}
      </label>`).join("")}
    <label class="bq-field">Generated prompt
      <textarea class="bq-textarea" rows="7" readonly>${esc(templatePrompt())}</textarea>
    </label>
    <div class="bq-row bq-wrap">
      <button class="bq-btn" data-action="tpl-copy">Copy prompt</button>
      <label>Send to
        <select data-action-change="tpl-account">
          <option value="">Choose account…</option>
          ${logged.map((a) => `<option value="${esc(keyOf(a))}" ${templateAccountKey === keyOf(a) ? "selected" : ""}>${esc(accountLabel(a))}</option>`).join("")}
        </select>
      </label>
      <button class="bq-btn bq-btn-accent" data-action="tpl-send">Send prompt</button>
    </div>
    ${logged.length ? "" : '<p class="bq-muted">No logged-in account to send to — copy still works.</p>'}`;
}

// ---------- 6. Split View (in-panel dual compare) ----------
function splitPane(key: string, which: "a" | "b"): string {
  const a = key ? findAccount(key) : undefined;
  return `<div class="bq-card">
    <label class="bq-field">${which === "a" ? "Left" : "Right"} account
      <select data-action-change="split-${which}">
        <option value="">Choose account…</option>
        ${accounts().map((x) => `<option value="${esc(keyOf(x))}" ${key === keyOf(x) ? "selected" : ""}>${esc(accountLabel(x))}</option>`).join("")}
      </select>
    </label>
    ${a ? `
      <div class="bq-quota-track"><div class="bq-quota-fill ${quota(a) !== null && (quota(a) as number) <= 15 ? "bq-low" : ""}" style="width:${quota(a) ?? 0}%"></div></div>
      <div>${esc(quotaLine(a))}</div>
      <div class="bq-muted">Login: ${esc(authLabel(a))}</div>
      <div class="bq-muted">Proxy: ${a.proxyUrl ? esc(a.proxyUrl) : "None set"}</div>
      <div class="bq-muted">Timezone: ${a.timezone ? esc(a.timezone) : "Default"}</div>
      <div class="bq-muted">Workspace: ${esc(workspaceMap[keyOf(a)] ?? "Unassigned")}</div>
      <button class="bq-btn bq-btn-accent" data-action="open" data-key="${esc(keyOf(a))}">Open this account</button>`
      : '<p class="bq-muted">Pick an account to compare.</p>'}
  </div>`;
}

function renderSplit(): string {
  return `
    <p class="bq-muted">Compare two accounts side by side with live quota, login, proxy and timezone data. Honest note: this panel cannot show two live chats at once — for true dual-chat split, use the desktop split mode in the main Buraaq window. Open either account from here.</p>
    <div class="bq-grid bq-grid-2">${splitPane(splitA, "a")}${splitPane(splitB, "b")}</div>`;
}

// ---------- 7. Share Intake ----------
function renderShare(): string {
  const logged = accounts().filter(isLoggedIn);
  const canShareOut = typeof navigator !== "undefined" && "share" in navigator;
  return `
    <p class="bq-muted">Paste text or a link, or drop it here, then send it to an account. Honest note: Android "Share to Buraaq" (Web Share Target) is not available inside the Tauri shell yet, so this paste/drop box is the intake for now.</p>
    <div class="bq-drop" id="bq-drop">
      Drop text or a text file here, or paste below.
      ${shareFileName ? `<div><strong>File:</strong> ${esc(shareFileName)}</div>` : ""}
      <div class="bq-row">
        <label class="bq-btn">Choose file<input type="file" id="bq-share-file" hidden /></label>
        ${canShareOut ? '<button class="bq-btn" data-action="share-out">Share out via system</button>' : ""}
      </div>
    </div>
    <textarea class="bq-textarea" data-draft="shareText" rows="5" placeholder="Paste text or link here…">${esc(shareText)}</textarea>
    <div class="bq-row bq-wrap">
      <label>Send to
        <select data-action-change="share-account">
          <option value="">Choose account…</option>
          ${logged.map((a) => `<option value="${esc(keyOf(a))}" ${shareAccountKey === keyOf(a) ? "selected" : ""}>${esc(accountLabel(a))}</option>`).join("")}
        </select>
      </label>
      <button class="bq-btn bq-btn-accent" data-action="share-send">Send to account</button>
      <button class="bq-btn" data-action="share-copy">Copy</button>
      <button class="bq-btn" data-action="share-clear">Clear</button>
    </div>`;
}

async function ingestFile(file: File): Promise<void> {
  shareFileName = file.name;
  if (file.type.startsWith("text/") || /\.(txt|md|json|csv|log)$/i.test(file.name)) {
    try {
      shareText = await file.text();
      toast(`Loaded text from ${file.name}`);
    } catch {
      toast(`Could not read ${file.name} as text.`);
    }
  } else {
    shareText = shareText || `File: ${file.name} (${Math.round(file.size / 1024)} KB)`;
    toast(`${file.name} noted. Non-text files cannot be sent from here yet — attach it inside the account chat.`);
  }
  renderContent();
}

// ---------- 9. Session Guardian ----------
function renderGuardian(): string {
  const warnings = guardianWarnings();
  const lastSeen = lsGet<number>(LS.guardianSeen, 0);
  return `
    <p class="bq-muted">Watches login state and cookie expiry for every account. Checked each time this panel opens${lastSeen ? `; last check ${new Date(lastSeen).toLocaleString()}` : ""}. The number on the Buraaq button is the warning count.</p>
    ${warnings.length ? warnings.map((w) => `
      <div class="bq-card bq-warn-${w.level}">
        <div class="bq-card-head"><strong>${esc(w.label)}</strong><span class="bq-chip bq-chip-warn">${w.level}</span></div>
        <div>${esc(w.text)}</div>
        <button class="bq-btn" data-action="open" data-key="${esc(w.key)}">Open account</button>
      </div>`).join("")
      : '<p>All sessions look healthy. No expiring cookies or logged-out accounts.</p>'}
    <div class="bq-card">
      <strong>Backup reminder</strong>
      <p class="bq-muted">Before a session expires, keep a backup: export/sync your Buraaq data from Settings, note which accounts use which proxy and timezone, and keep login details in your password manager (never in chat).</p>
      <button class="bq-btn" data-action="guardian-checklist">Copy backup checklist</button>
      <button class="bq-btn" data-action="refresh">Re-check now</button>
    </div>`;
}

// ---------- 10. Theme Studio ----------
function applyTheme(): void {
  const preset = THEMES[themeName] ?? THEMES.royal;
  const accent = customAccent || preset.accent;
  root.style.setProperty("--bq-accent", accent);
  root.style.setProperty("--bq-accent2", customAccent ? accent : preset.accent2);
}

function renderTheme(): string {
  return `
    <p class="bq-muted">Themes style this Buraaq panel and button. The app-wide theme stays in Settings — this studio does not change it.</p>
    <div class="bq-row bq-wrap">
      ${Object.entries(THEMES).map(([id, t]) => `
        <button class="bq-chip-btn ${themeName === id && !customAccent ? "bq-chip-on" : ""}" data-action="theme-pick" data-id="${id}">
          <span class="bq-swatch" style="background:${t.accent}"></span>${t.label}
        </button>`).join("")}
    </div>
    <label class="bq-field">Custom accent colour
      <input type="color" data-action-change="theme-accent" value="${esc(customAccent || (THEMES[themeName]?.accent ?? "#d4af37"))}"/>
    </label>
    <div class="bq-row">
      <button class="bq-btn" data-action="theme-reset">Reset to Royal Gold</button>
      <span class="bq-muted">Current: ${customAccent ? `custom ${esc(customAccent)}` : esc(THEMES[themeName]?.label ?? "Royal Gold")}. Saved on this device.</span>
    </div>`;
}

// ---------- 8. Roman Urdu / English command bar ----------
function gotoTab(tab: TabId): void {
  activeTab = tab;
  setPanel(true);
  renderContent();
}

function runCommand(raw: string): void {
  const cmd = raw.trim().toLowerCase();
  if (!cmd) return;
  const all = accounts();

  if (/quota|kitna|batao|remaining/.test(cmd)) {
    const lines = all.map((a, i) => `#${i + 1} ${accountLabel(a)}: ${quotaLine(a)}`);
    toast(lines.length ? lines.join(" | ") : "No accounts yet.");
    gotoTab("center");
    return;
  }
  if (/best|sab se acha|behtreen/.test(cmd)) {
    const best = bestAccount();
    if (best) void openAccount(best);
    else toast("No logged-in account. Pehle login karo.");
    return;
  }
  const tabWords: [RegExp, TabId][] = [
    [/command center|center|home/, "center"],
    [/many minds|minds|sab ko|all accounts/, "minds"],
    [/router|route|recommend/, "router"],
    [/workspace/, "workspaces"],
    [/template/, "templates"],
    [/split|compare/, "split"],
    [/share|intake/, "share"],
    [/guardian|session|expiry|expire/, "guardian"],
    [/theme|color|colour|rang/, "theme"],
  ];
  const numMatch = cmd.match(/account\s*(\d+)|(\d+)\s*(?:number|wala|no\.?)/);
  if (numMatch && /kholo|open|chalao|jao|go/.test(cmd)) {
    const n = parseInt(numMatch[1] ?? numMatch[2], 10);
    const target = all[n - 1];
    if (target) void openAccount(target);
    else toast(`Account ${n} nahi mila. Total ${all.length} accounts hain.`);
    return;
  }
  if (/kholo|open|chalao/.test(cmd)) {
    const byProvider = all.find(
      (a) =>
        cmd.includes(a.providerId.toLowerCase()) ||
        cmd.includes(providerName(a).toLowerCase()),
    );
    const byAlias = all.find((a) => a.alias && cmd.includes(a.alias.toLowerCase()));
    const target = byAlias ?? byProvider;
    if (target) { void openAccount(target); return; }
  }
  for (const [re, tab] of tabWords) {
    if (re.test(cmd)) { gotoTab(tab); toast(`Opened ${TABS.find((t) => t.id === tab)?.label}`); return; }
  }
  toast('Samajh nahi aya. Try: "account 3 kholo", "quota batao", "best account", "command center".');
}

function startVoice(): void {
  const w = window as unknown as Record<string, unknown>;
  const Ctor = (w["SpeechRecognition"] ?? w["webkitSpeechRecognition"]) as
    | (new () => {
        lang: string;
        interimResults: boolean;
        onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
        onerror: (() => void) | null;
        start: () => void;
      })
    | undefined;
  if (!Ctor) {
    toast("Voice is not available on this device — type the command instead.");
    return;
  }
  try {
    const rec = new Ctor();
    rec.lang = "ur-PK";
    rec.interimResults = false;
    rec.onresult = (e) => {
      const text = e.results?.[0]?.[0]?.transcript ?? "";
      if (text) { commandText = text; renderContent(); runCommand(text); }
    };
    rec.onerror = () => toast("Voice sunai nahi diya — type the command instead.");
    rec.start();
    toast("Listening… bolen: account 3 kholo");
  } catch {
    toast("Voice is not available on this device — type the command instead.");
  }
}

// ---------- Panel render + events ----------

// ---- IP Shield (feature 11) ----
interface IpShieldStatus {
  providerId: string; uuid: string; lockEnabled: boolean;
  proxyConfigured: boolean; proxyKind: string; proxyPoolId: string | null;
  configuredProxyEndpoint: string | null; accountTimezone: string | null;
  deviceTimezone: string | null; protected: boolean; warning: string | null;
}
interface IpShieldLeakTestResult {
  providerId: string; uuid: string; lockEnabled: boolean;
  proxyConfigured: boolean; proxyUsed: boolean; proxyEndpoint: string | null;
  configuredProxyEndpoint: string | null; ip: string | null;
  country: string | null; countryCode: string | null; region: string | null;
  city: string | null; timezone: string | null; isp: string | null;
  org: string | null; asn: string | null; isDatacenterGuess: boolean | null;
  accountTimezone: string | null; deviceTimezone: string | null;
  endpoint: string | null; measuredAtMs: number; error: string | null;
}
const shieldStatus = new Map<string, IpShieldStatus>();
const shieldResults = new Map<string, IpShieldLeakTestResult>();
const shieldBusy = new Set<string>();
let shieldWebrtcNote = "";

async function shieldLoad(acct: AccountRecord): Promise<void> {
  const key = keyOf(acct);
  try {
    const st = await invoke<IpShieldStatus>("get_ip_shield_status", {
      providerId: acct.providerId, uuid: acct.uuid,
    });
    shieldStatus.set(key, st);
  } catch { /* backend without IP Shield: card shows unknown state */ }
}

async function shieldToggle(acct: AccountRecord): Promise<void> {
  const key = keyOf(acct);
  const cur = shieldStatus.get(key);
  shieldBusy.add(key); renderContent();
  try {
    const st = await invoke<IpShieldStatus>("set_ip_shield_lock", {
      providerId: acct.providerId, uuid: acct.uuid, enabled: !(cur?.lockEnabled),
    });
    shieldStatus.set(key, st);
    toast(st.protected
      ? "IP Shield ON: proxy fail = connection blocked, real IP will not be used."
      : st.lockEnabled
        ? "Lock ON but no proxy configured — NOT protected yet. Add a static proxy first."
        : "IP Shield lock OFF.");
  } catch (err) { toast(`IP Shield failed: ${String(err)}`); }
  shieldBusy.delete(key); renderContent();
}

async function shieldTest(acct: AccountRecord): Promise<void> {
  const key = keyOf(acct);
  shieldBusy.add(key); renderContent();
  try {
    const r = await invoke<IpShieldLeakTestResult>("run_ip_shield_leak_test", {
      providerId: acct.providerId, uuid: acct.uuid,
    });
    shieldResults.set(key, r);
    void shieldLoad(acct);
  } catch (err) { toast(`Leak test failed: ${String(err)}`); }
  shieldBusy.delete(key); renderContent();
}

async function shieldWebrtcCheck(): Promise<void> {
  const RTC = (window as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  if (!RTC) {
    shieldWebrtcNote = "WebRTC: RTCPeerConnection not available in this WebView — no WebRTC IP leak path here.";
    renderContent(); return;
  }
  shieldWebrtcNote = "WebRTC: checking for local IP candidates in this manager window…";
  renderContent();
  try {
    const pc = new (RTC as new (c?: unknown) => {
      createDataChannel: (n: string) => void;
      createOffer: () => Promise<unknown>;
      setLocalDescription: (d: unknown) => Promise<void>;
      onicecandidate: ((e: { candidate: { candidate: string } | null }) => void) | null;
      close: () => void;
    })({ iceServers: [] });
    const ips = new Set<string>();
    pc.createDataChannel("buraaq");
    pc.onicecandidate = (e) => {
      const m = e.candidate?.candidate.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
      if (m) ips.add(m[1]);
    };
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((res) => setTimeout(res, 1500));
    pc.close();
    shieldWebrtcNote = ips.size
      ? `WebRTC: local candidates seen in manager window (${[...ips].join(", ")}). Account WebViews with IP Shield ON have RTCPeerConnection removed; this check only measures the manager window.`
      : "WebRTC: no local IP candidates exposed in this manager window. Account WebViews with IP Shield ON have RTCPeerConnection removed.";
  } catch (err) {
    shieldWebrtcNote = `WebRTC check could not run here: ${String(err)}`;
  }
  renderContent();
}

function renderShield(): string {
  const accounts = snapshot?.accounts ?? [];
  const deviceTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const cards = accounts.map((acct, i) => {
    const key = keyOf(acct);
    const st = shieldStatus.get(key);
    if (!st && !shieldBusy.has(key)) void shieldLoad(acct).then(() => { if (activeTab === "shield") renderContent(); });
    const r = shieldResults.get(key);
    const busy = shieldBusy.has(key);
    const stateLine = !st
      ? "Status: loading…"
      : st.protected
        ? "🛡 Protected: lock ON + proxy configured. Proxy fail = blocked, no direct fallback."
        : st.lockEnabled
          ? `⚠ Lock ON but NO proxy configured — not protected. ${esc(st.warning ?? "")}`
          : st.proxyConfigured
            ? "Proxy configured, lock OFF. Turn lock ON for fail-closed protection."
            : "No proxy configured. Add your own static proxy in account settings, then turn lock ON.";
    let result = "";
    if (r) {
      if (r.error) {
        result = `<p class="bq-muted">Leak test: ${esc(r.error)}${r.proxyConfigured ? " (direct IP was NOT measured — fail-closed)" : ""}</p>`;
      } else {
        const tzMismatch = r.timezone && r.timezone !== deviceTz;
        const acctTzMismatch = r.timezone && r.accountTimezone && r.timezone !== r.accountTimezone;
        result = `<div class="bq-muted">
          <div>Exit IP: <strong>${esc(r.ip ?? "?")}</strong> ${r.proxyUsed ? "(through account proxy)" : "(DIRECT baseline — no proxy configured)"}</div>
          <div>Location: ${esc([r.city, r.region, r.country].filter(Boolean).join(", ") || "?")} · Timezone: ${esc(r.timezone ?? "?")}</div>
          <div>ISP: ${esc(r.isp ?? "?")} · Org: ${esc(r.org ?? "?")} · ASN: ${esc(r.asn ?? "?")}</div>
          ${r.isDatacenterGuess === true ? `<div>⚠ Looks like datacenter/VPN IP (guess from ISP name). Heavy endpoints like video generation may flag/block such IPs. A residential/static ISP proxy is safer.</div>` : ""}
          ${r.isDatacenterGuess === false ? `<div>IP does not look like a known datacenter (heuristic guess, not a guarantee).</div>` : ""}
          ${tzMismatch ? `<div>⚠ Timezone mismatch: exit IP timezone ${esc(r.timezone ?? "")} vs device ${esc(deviceTz)}. Sites can notice this; set the account timezone to match the proxy country.</div>` : ""}
          ${acctTzMismatch ? `<div>⚠ Account timezone ${esc(r.accountTimezone ?? "")} does not match exit IP timezone ${esc(r.timezone ?? "")}.</div>` : ""}
          <div>DNS: proxied paths resolve hostnames at the proxy (CONNECT/SOCKS5 remote DNS), not locally.</div>
        </div>`;
      }
    }
    return `<div class="bq-card">
      <div><strong>#${i + 1} ${esc(accountLabel(acct))}</strong> <span class="bq-muted">${esc(acct.providerId)}</span></div>
      <p class="bq-muted">${stateLine}</p>
      ${st?.configuredProxyEndpoint ? `<p class="bq-muted">Static proxy: ${esc(st.configuredProxyEndpoint)} (${esc(st.proxyKind)})</p>` : ""}
      <div class="bq-row">
        <button class="bq-btn" data-action="shield-toggle" data-key="${esc(key)}" ${busy ? "disabled" : ""}>${st?.lockEnabled ? "Turn lock OFF" : "Turn lock ON (kill switch)"}</button>
        <button class="bq-btn" data-action="shield-test" data-key="${esc(key)}" ${busy ? "disabled" : ""}>${busy ? "Working…" : "Run leak test"}</button>
      </div>
      ${result}
    </div>`;
  }).join("");
  return `<p class="bq-muted">Static IP comes from <strong>your own custom proxy/VPS</strong> set per account — Buraaq cannot invent a residential IP. With the lock ON, if the proxy fails the connection is blocked instead of leaking your real IP/geo/ISP. This is protection against leaks, not a promise of being undetectable: sites still see the proxy exit IP, and your proxy provider sees connection metadata.</p>
    <p class="bq-muted">Feature-gating check: if the dashboard opens but one feature (e.g. video generation) is blocked, that is usually an account/region feature lock, not an IP leak. Token balance does not guarantee every feature is unlocked. Buraaq does not bypass account-level restrictions.</p>
    <div class="bq-row"><button class="bq-btn" data-action="shield-webrtc">Check WebRTC leak (manager window)</button></div>
    ${shieldWebrtcNote ? `<p class="bq-muted">${esc(shieldWebrtcNote)}</p>` : ""}
    ${cards || '<p class="bq-muted">No accounts yet. Add an account and its static proxy first.</p>'}`;
}

function renderContent(): void {
  if (!contentEl) return;
  const tabBtns = TABS.map(
    (t) => `<button class="bq-tab ${activeTab === t.id ? "bq-tab-on" : ""}" data-action="tab" data-id="${t.id}">${t.label}${t.id === "guardian" && guardianWarnings().length ? ` (${guardianWarnings().length})` : ""}</button>`,
  ).join("");
  let body = "";
  if (snapshotError && !snapshot) {
    body = `<p class="bq-muted">Could not load accounts: ${esc(snapshotError)}. Is the Buraaq backend running?</p>
      <button class="bq-btn" data-action="refresh">Retry</button>`;
  } else {
    switch (activeTab) {
      case "center": body = renderCenter(); break;
      case "minds": body = renderMinds(); break;
      case "router": body = renderRouter(); break;
      case "workspaces": body = renderWorkspaces(); break;
      case "templates": body = renderTemplates(); break;
      case "split": body = renderSplit(); break;
      case "share": body = renderShare(); break;
      case "guardian": body = renderGuardian(); break;
      case "shield": body = renderShield(); break;
      case "theme": body = renderTheme(); break;
    }
  }
  panelEl.innerHTML = `
    <div class="bq-head">
      <strong class="bq-title">Buraaq</strong>
      <div class="bq-command">
        <input class="bq-input" id="bq-command-input" data-draft="commandText"
          placeholder='Command: "account 3 kholo" · "quota batao" · "best account"'
          value="${esc(commandText)}"/>
        <button class="bq-btn" data-action="command-run">Run</button>
        <button class="bq-btn" data-action="command-mic" title="Voice command">Mic</button>
      </div>
      <button class="bq-btn" data-action="close" aria-label="Close Buraaq panel">✕</button>
    </div>
    <div class="bq-tabs">${tabBtns}</div>
    <div class="bq-body" id="bq-body">${body}</div>`;
  contentEl = panelEl.querySelector("#bq-body") as HTMLDivElement;
  wireDropZone();
}

function wireDropZone(): void {
  const drop = panelEl.querySelector("#bq-drop");
  const fileInput = panelEl.querySelector<HTMLInputElement>("#bq-share-file");
  fileInput?.addEventListener("change", () => {
    const f = fileInput.files?.[0];
    if (f) void ingestFile(f);
  });
  if (!drop) return;
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("bq-drop-on"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("bq-drop-on"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("bq-drop-on");
    const dt = (e as DragEvent).dataTransfer;
    const f = dt?.files?.[0];
    if (f) { void ingestFile(f); return; }
    const text = dt?.getData("text/plain") ?? "";
    if (text) { shareText = text; renderContent(); toast("Dropped text ready to send."); }
  });
}

function setPanel(open: boolean): void {
  panelOpen = open;
  panelEl.style.display = open ? "flex" : "none";
  if (open) {
    lsSet(LS.guardianSeen, Date.now());
    void refreshSnapshot().then(renderContent);
    renderContent();
  }
}

async function handleAction(action: string, el: HTMLElement): Promise<void> {
  const key = el.dataset.key ?? "";
  const acct = key ? findAccount(key) : undefined;
  switch (action) {
    case "close": setPanel(false); break;
    case "tab": activeTab = el.dataset.id as TabId; renderContent(); break;
    case "refresh": await refreshSnapshot(); renderContent(); toast("Refreshed."); break;
    case "open": if (acct) await openAccount(acct); else toast("Account not found — refresh."); break;
    case "best": {
      const best = bestAccount();
      if (best) await openAccount(best);
      else toast("No logged-in account.");
      break;
    }
    case "ws-filter": workspaceFilter = el.dataset.ws ?? "All"; renderContent(); break;
    case "ws-goto": workspaceFilter = el.dataset.ws ?? "All"; gotoTab("center"); break;
    case "minds-send": await mindsSend(); break;
    case "minds-refresh":
      await refreshSnapshot();
      for (const r of mindResults) {
        const a = findAccount(r.key);
        if (a && r.status === "sent") r.reply = latestReply(a)?.text ?? r.reply;
      }
      renderContent();
      toast("Replies refreshed from account chats.");
      break;
    case "minds-pick": mindFinalKey = key; renderContent(); toast("Marked as final answer."); break;
    case "minds-copy": {
      const r = mindResults.find((x) => x.key === key);
      if (r?.reply) await copyText(r.reply, "Reply copied.");
      break;
    }
    case "minds-copy-final": {
      const r = mindResults.find((x) => x.key === mindFinalKey);
      if (r?.reply) await copyText(r.reply, "Final answer copied.");
      else toast("Pick a final answer first.");
      break;
    }
    case "shield-toggle": if (acct) await shieldToggle(acct); break;
    case "shield-test": if (acct) await shieldTest(acct); break;
    case "shield-webrtc": await shieldWebrtcCheck(); break;
    case "router-run": routerRecommend(); renderContent(); break;
    case "router-copy":
      if (routerTask.trim()) await copyText(routerTask.trim(), "Task prompt copied.");
      else toast("Write the task first.");
      break;
    case "router-send":
      if (!acct) toast("Recommend an account first.");
      else if (!routerTask.trim()) toast("Write the task first.");
      else {
        try { await sendToAccount(acct, routerTask.trim()); toast(`Task sent to ${accountLabel(acct)}.`); }
        catch (err) { toast(`Send failed: ${String(err)}`); }
      }
      break;
    case "tpl-pick": templateId = el.dataset.id ?? "video"; renderContent(); break;
    case "tpl-copy":
      templateUse[templateId] = (templateUse[templateId] ?? 0) + 1;
      lsSet(LS.templateUse, templateUse);
      await copyText(templatePrompt(), "Prompt copied.");
      renderContent();
      break;
    case "tpl-send": {
      const target = templateAccountKey ? findAccount(templateAccountKey) : undefined;
      if (!target) { toast("Choose an account to send to."); break; }
      try {
        await sendToAccount(target, templatePrompt());
        templateUse[templateId] = (templateUse[templateId] ?? 0) + 1;
        lsSet(LS.templateUse, templateUse);
        toast(`Prompt sent to ${accountLabel(target)}.`);
        renderContent();
      } catch (err) { toast(`Send failed: ${String(err)}`); }
      break;
    }
    case "share-send": {
      const target = shareAccountKey ? findAccount(shareAccountKey) : undefined;
      if (!shareText.trim()) { toast("Paste or drop something first."); break; }
      if (!target) { toast("Choose an account."); break; }
      try {
        await sendToAccount(target, shareText.trim());
        toast(`Sent to ${accountLabel(target)}.`);
      } catch (err) { toast(`Send failed: ${String(err)}`); }
      break;
    }
    case "share-copy":
      if (shareText.trim()) await copyText(shareText.trim(), "Copied.");
      else toast("Nothing to copy yet.");
      break;
    case "share-clear": shareText = ""; shareFileName = ""; renderContent(); break;
    case "share-out":
      try {
        await navigator.share({ title: "Buraaq", text: shareText || "Shared from Buraaq" });
      } catch { /* user cancelled the system sheet */ }
      break;
    case "guardian-checklist": {
      const warnings = guardianWarnings();
      const text = [
        "Buraaq backup checklist",
        "1. Export/sync Buraaq data from Settings.",
        "2. Note each account's proxy and timezone.",
        "3. Keep login details in a password manager, never in chat.",
        warnings.length
          ? `4. Fix these sessions first: ${warnings.map((w) => w.label).join(", ")}`
          : "4. All sessions healthy at last check.",
      ].join("\n");
      await copyText(text, "Backup checklist copied.");
      break;
    }
    case "theme-pick":
      themeName = el.dataset.id ?? "royal";
      customAccent = "";
      lsSet(LS.theme, themeName);
      lsSet(LS.accent, customAccent);
      applyTheme();
      renderContent();
      break;
    case "theme-reset":
      themeName = "royal";
      customAccent = "";
      lsSet(LS.theme, themeName);
      lsSet(LS.accent, customAccent);
      applyTheme();
      renderContent();
      toast("Royal Gold restored.");
      break;
    case "command-run": runCommand(commandText); break;
    case "command-mic": startVoice(); break;
  }
}

function handleChange(kind: string, el: HTMLInputElement | HTMLSelectElement): void {
  const key = el.dataset.key ?? "";
  switch (kind) {
    case "assign-ws": {
      const v = el.value as Workspace | "";
      if (v) workspaceMap[key] = v;
      else delete workspaceMap[key];
      lsSet(LS.workspaces, workspaceMap);
      toast(v ? `Assigned to ${v}.` : "Workspace removed.");
      renderContent();
      break;
    }
    case "minds-toggle":
      if ((el as HTMLInputElement).checked) mindsSelected.add(key);
      else mindsSelected.delete(key);
      break;
    case "router-category": routerCategory = el.value; break;
    case "tpl-account": templateAccountKey = el.value; break;
    case "share-account": shareAccountKey = el.value; break;
    case "split-a": splitA = el.value; renderContent(); break;
    case "split-b": splitB = el.value; renderContent(); break;
    case "theme-accent":
      customAccent = el.value;
      lsSet(LS.accent, customAccent);
      applyTheme();
      renderContent();
      break;
  }
}

function init(): void {
  if (document.getElementById("buraaq-v11-root")) return;
  root = document.createElement("div");
  root.id = "buraaq-v11-root";
  root.innerHTML = `
    <button id="bq-fab" aria-label="Open Buraaq Command Center">
      Buraaq<span id="bq-fab-badge"></span>
    </button>
    <div id="bq-panel" style="display:none"></div>
    <div id="bq-toast" role="status"></div>`;
  document.body.appendChild(root);
  fabBadge = root.querySelector("#bq-fab-badge") as HTMLSpanElement;
  panelEl = root.querySelector("#bq-panel") as HTMLDivElement;
  toastEl = root.querySelector("#bq-toast") as HTMLDivElement;
  contentEl = panelEl;
  applyTheme();

  root.querySelector("#bq-fab")?.addEventListener("click", () => setPanel(!panelOpen));
  panelEl.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (el?.dataset.action) void handleAction(el.dataset.action, el);
  });
  panelEl.addEventListener("change", (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const kind = el.dataset?.actionChange;
    if (kind) handleChange(kind, el);
  });
  panelEl.addEventListener("input", (e) => {
    const el = e.target as HTMLInputElement | HTMLTextAreaElement;
    const draft = el.dataset?.draft;
    if (draft === "mindsPrompt") mindsPrompt = el.value;
    else if (draft === "routerTask") routerTask = el.value;
    else if (draft === "shareText") shareText = el.value;
    else if (draft === "commandText") commandText = el.value;
    const tplField = el.dataset?.tplField;
    if (tplField) {
      templateFields[tplField] = el.value;
      const out = panelEl.querySelector<HTMLTextAreaElement>("textarea[readonly]");
      if (out) out.value = templatePrompt();
    }
  });
  panelEl.addEventListener("keydown", (e) => {
    if ((e.target as HTMLElement).id === "bq-command-input" && e.key === "Enter") {
      runCommand(commandText);
    }
  });

  void refreshSnapshot();
  window.setInterval(() => void refreshSnapshot(), 15_000);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
