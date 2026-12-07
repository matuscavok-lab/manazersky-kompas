import { getStore } from "https://esm.sh/@netlify/blobs@8.1.0";
import {
  AI_USAGE_STORE_NAME,
  LICENSE_STORE_NAME,
  USERS_STORE_NAME,
  buildCorsHeaders,
  extractBearerToken,
  getAiDailyLimitForTier,
  getAiUsageBlobKey,
  getEnv,
  jsonResponse,
  normalizeEmail,
  normalizeTier,
  readOrSeedLicenseDb,
  readOrSeedUsersDb,
  verifySessionToken,
  verifySingleLicenseKey,
} from "./_shared/security.js";

export const config = { path: ["/api/ai-advisor"] };

const MAX_AI_REQUEST_BYTES = 96 * 1024;
const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const DEFAULT_GEMINI_MODEL = "gemini-4-hydrogen";
const GEMINI_API_TIMEOUT_MS = 25000;

function sanitizeText(val, maxLen = 600) {
  return String(val ?? "")
    .replace(/\u0000/g, "")
    .trim()
    .slice(0, maxLen);
}

function clampNumber(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function resolveGeminiModel() {
  const raw = sanitizeText(getEnv("GEMINI_MODEL"), 80);
  if (!raw) return DEFAULT_GEMINI_MODEL;
  if (/^gemini-(1\.5|2\.0|2\.5)/i.test(raw)) {
    return DEFAULT_GEMINI_MODEL;
  }
  return raw;
}

async function resolveAuthoritativeUserTier(user) {
  let effectiveTier = normalizeTier(user.tier || "free");
  const existingKey = String(user.licenseKey || "").trim();

  if (existingKey) {
    const licenseStore = getStore({ name: LICENSE_STORE_NAME, consistency: "strong" });
    const licenseDb = await readOrSeedLicenseDb(licenseStore);
    const parsedLic = await verifySingleLicenseKey(
      existingKey,
      licenseDb,
      getEnv("LICENSE_HMAC_SECRET"),
    );
    if (parsedLic.valid && parsedLic.tier) {
      effectiveTier = normalizeTier(parsedLic.tier);
    } else {
      effectiveTier = "free";
    }
  } else if (effectiveTier === "edu_pro" || effectiveTier === "enterprise_pro") {
    effectiveTier = "free";
  }

  return effectiveTier;
}

function buildQuotaSnapshot(tier, dailyLimit, usedToday, resetDate) {
  const unlimited = !Number.isFinite(dailyLimit);
  const safeUsed = Math.max(0, Math.floor(Number(usedToday) || 0));
  return {
    tier,
    limit: unlimited ? null : dailyLimit,
    unlimited,
    used: safeUsed,
    remaining: unlimited ? null : Math.max(0, dailyLimit - safeUsed),
    resetDate,
  };
}

function buildResponseSchema(mode) {
  if (mode === "brainstorm") {
    return {
      type: "object",
      properties: {
        summary: { type: "string", description: "Stručné strategické zhrnutie vygenerovaných faktorov po slovensky." },
        suggestedSubtitle: { type: "string", description: "Odporúčaný podnadpis alebo vymedzenie analýzy." },
        methodologyTip: { type: "string", description: "Praktická metodická rada k váham, hodnotám alebo rizikám." },
        factors: {
          type: "array",
          items: {
            type: "object",
            properties: {
              category: { type: "string", description: "Kód sekcie/kategórie pre danú metódu (napr. strengths, weaknesses, S, T, E_econ, P, ludia, stroje, rivalry, penetration...)." },
              categoryLabel: { type: "string", description: "Ľudsky čitateľný názov kategórie v slovenčine." },
              title: { type: "string", description: "Konkrétny, realistický názov faktora, rizika alebo iniciatívy." },
              detail: { type: "string", description: "Detailný popis, príčina, dôsledok alebo odporúčané opatrenie." },
              effectType: { type: "string", enum: ["positive", "negative", "neutral"] },
              weight: { type: "number", description: "Váha faktora (napr. 0.15 až 0.40)." },
              score: { type: "integer", description: "Primárne skóre / intenzita / pravdepodobnosť (1-5 alebo 1-10 podľa metódy)." },
              secondaryScore: { type: "integer", description: "Sekundárne skóre / dopad / závažnosť (1-5 alebo 1-10 podľa metódy)." },
              detectionScore: { type: "integer", description: "Skóre odhaliteľnosti PO pre FMEA (1-10)." },
            },
            required: ["category", "categoryLabel", "title", "detail"],
          },
        },
      },
      required: ["summary", "methodologyTip", "factors"],
    };
  }

  if (mode === "contradictions") {
    return {
      type: "object",
      properties: {
        consistencyScore: { type: "integer", description: "Skóre logickej konzistencie naprieč metódami od 0 do 100." },
        verdict: { type: "string", description: "Celkový expertný verdikt konzistencie medzi metódami." },
        analyzedMethods: {
          type: "array",
          items: { type: "string" },
        },
        contradictions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              severity: { type: "string", enum: ["high", "medium", "low"] },
              methodsInvolved: { type: "string", description: "Napr. SWOT ↔ STEEP alebo SWOT ↔ FMEA" },
              finding: { type: "string", description: "Presný opis zisteného logického rozporu alebo slepého miesta." },
              recommendation: { type: "string", description: "Konkrétne opatrenie ako metódy zosúladiť." },
            },
            required: ["severity", "methodsInvolved", "finding", "recommendation"],
          },
        },
        synergies: {
          type: "array",
          items: { type: "string" },
        },
      },
      required: ["consistencyScore", "verdict", "analyzedMethods", "contradictions", "synergies"],
    };
  }

  return {
    type: "object",
    properties: {
      headline: { type: "string", description: "Výstižný strategický alebo akademický nadpis syntézy." },
      academicDiscussion: { type: "string", description: "Rozšírená akademická diskusia v trpnom rode pre diplomovú/bakalársku prácu (3-4 odborné odseky v slovenčine)." },
      executiveSummaryParagraph: { type: "string", description: "Stručné exekutívne zhrnutie pre vedenie podniku a správnu radu." },
      executiveRecommendations: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            rationale: { type: "string" },
            horizon: { type: "string", description: "Napr. Okamžite (0-3 mes.) alebo Strednodobo (3-12 mes.)" },
            priority: { type: "string", enum: ["Kritická", "Vysoká", "Stredná"] },
          },
          required: ["title", "rationale", "horizon", "priority"],
        },
      },
      defenseQuestions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            question: { type: "string", description: "Náročná otázka oponenta alebo člena predstavenstva." },
            answerOutline: { type: "string", description: "Argumentačná osnova odpovede opretá o dáta." },
          },
          required: ["question", "answerOutline"],
        },
      },
    },
    required: [
      "headline",
      "academicDiscussion",
      "executiveSummaryParagraph",
      "executiveRecommendations",
      "defenseQuestions",
    ],
  };
}

function getMethodCategoryGuide(methodId) {
  switch (methodId) {
    case "swot":
      return "Použi výhradne category: 'strengths' (S), 'weaknesses' (W), 'opportunities' (O), 'threats' (T). Navrhni aspoň 2 položky do každej zo 4 sekcií (spolu 8-10 faktorov), weight 0.15-0.45, score 1-5.";
    case "steep-analysis":
      return "Použi category z: 'S' (Sociálno-demografické), 'T' (Technologické), 'E_econ' (Ekonomické), 'E_ecol' (Ekologické), 'P' (Politicko-právne). effectType nastav na 'positive' (príležitosť) alebo 'negative' (hrozba). Navrhni 5-8 faktorov.";
    case "ishikawa":
      return "Použi category z: 'ludia', 'stroje', 'material', 'metoda', 'meranie', 'prostredie'. score nastav 1-5 (vplyv). Navrhni 6-8 príčin.";
    case "eisenhower":
      return "Použi category z: 'do_first', 'schedule', 'delegate', 'eliminate'. score = dôležitosť (1-5), secondaryScore = naliehavosť (1-5). Navrhni 4-8 úloh.";
    case "porter-5-forces":
      return "Použi category z: 'rivalry', 'buyers', 'newEntrants', 'suppliers', 'substitutes'. score = intenzita sily (1-5), weight 0.10-0.40. Navrhni 5-8 faktorov.";
    case "space-matrix":
      return "Použi category z: 'FS' (Finančná sila), 'CA' (Konkurenčná výhoda), 'ES' (Stabilita prostredia), 'IS' (Sila odvetvia). score = 1-6. Navrhni 4-8 faktorov.";
    case "ansoff-matrix":
      return "Použi category z: 'penetration', 'market_dev', 'product_dev', 'diversification'. score = rastový potenciál (1-5), secondaryScore = realizovateľnosť (1-5).";
    case "fmea":
      return "Použi category: 'process_fmea'. title = názov procesného kroku a spôsobu poruchy, detail = možný následok | príčina | odporúčané opatrenie, score = PV (1-10), secondaryScore = VV (1-10), detectionScore = PO (1-10). Navrhni 4-6 položiek.";
    case "risk-matrix":
      return "Použi category: 'risk'. title = názov rizika, detail = príčina a následok + mitigačné opatrenie, score = pravdepodobnosť (1-5), secondaryScore = dopad (1-5). Navrhni 5-7 rizík.";
    case "pareto":
      return "Použi category: 'pareto_item'. title = príčina / chyba, score = kvantitatívna frekvencia alebo strata (napr. 10-200). Navrhni 6-8 príčin tak, aby prvé 2-3 tvorili cca 80 % sumy.";
    case "bcg-matrix":
      return "Použi category z: 'star', 'cash_cow', 'question_mark', 'dog'. title = produkt/SBU, score = miera rastu trhu v % (0-30), secondaryScore = náš trhový podiel v % (5-60). Navrhni 4 produkty.";
    case "vrio":
      return "Použi category: 'resource'. title = názov zdroja/schopnosti, detail = hodnotenie V/R/I/O a návrh zlepšenia. Navrhni 4-6 zdrojov.";
    case "gap-analysis":
      return "Použi category: 'gap'. title = oblasť alebo KPI, detail = súčasný stav -> cieľový stav a nápravná akcia, score = súčasnosť (1-10), secondaryScore = cieľ (1-10). Navrhni 4-6 medzier.";
    case "bow-tie":
      return "Použi category z: 'threat' (hrozba) alebo 'barrier' (preventívna bariéra). effectType = 'negative' pre hrozby a 'positive' pre bariéry. Navrhni 4-6 prvkov.";
    default:
      return "Použi category: 'factor'. Navrhni 4-8 konkrétnych, praxi blízkych manažérskych položiek pre danú metódu s výstižným popisom (detail) a odhadnutým skóre (1-5).";
  }
}

function buildPromptsForMode(mode, payload) {
  const methodId = sanitizeText(payload.methodId || "swot", 64);
  const methodName = sanitizeText(payload.methodName || methodId, 140);
  const projectTitle = sanitizeText(payload.projectTitle || "", 200);
  const topicOrCompany = sanitizeText(payload.topicOrCompany || projectTitle || "Analyzovaný podnik", 240);
  const focusHint = sanitizeText(payload.focusHint || "", 500);
  const appProfile = payload.appProfile === "enterprise" ? "enterprise" : "edu";
  const currentDigest = sanitizeText(payload.currentMethodDigest || "", 3500);
  const crossDigest = sanitizeText(payload.crossMethodsDigest || "", 7000);

  const systemInstruction =
    "Si špičkový slovenský strategický manažmentový konzultant a univerzitný metodik kvality a rizík (odborník na metodiku Míka, Hudáková, Buganová, STN ISO 9001, ISO 31000, CAF/EFQM). " +
    "Komunikuješ výhradne v spisovnej slovenčine, vecne, analyticky, bez vaty a prázdnych fráz. " +
    "Vždy vraciaš striktne validný JSON zodpovedajúci požadovanej schéme.";

  if (mode === "brainstorm") {
    const input =
      `ÚLOHA: Automatický brainstorming faktorov pre metódu "${methodName}" (${methodId}).\n` +
      `TÉMA / NÁZOV FIRMY: ${topicOrCompany}\n` +
      (focusHint ? `ŠPECIFICKÉ ZAMERANIE / KONTEXT: ${focusHint}\n` : "") +
      `METODICKÝ NÁVOD PRE KATEGÓRIE: ${getMethodCategoryGuide(methodId)}\n` +
      (currentDigest ? `AKTUÁLNE VYPLNENÉ ÚDAJE V TEJTO METÓDE (neduplikuj ich doslova, ale nadviaž na ne):\n${currentDigest}\n` : "") +
      `Požiadavka: Vygeneruj konkrétne, reálne a kvantifikovateľné faktory šité presne na uvedenú firmu/tému.`;
    return { systemInstruction, input };
  }

  if (mode === "contradictions") {
    const input =
      `ÚLOHA: Hĺbková krížová kontrola logických rozporov a slepých miest medzi manažérskymi metódami projektu.\n` +
      `NÁZOV PROJEKTU / SUBJEKTU: ${topicOrCompany}\n` +
      `AKTÍVNA METÓDA: ${methodName} (${methodId})\n` +
      `ZHRNUTIE METÓD PROJEKTU:\n${crossDigest || currentDigest || "Žiadne ďalšie metódy neboli poskytnuté."}\n` +
      `Požiadavka: Porovnaj navzájom údaje medzi metódami (napr. SWOT vs. STEEP vs. FMEA vs. Matica rizík vs. Ishikawa vs. Finančná analýza). ` +
      `Identifikuj konkrétne logické rozpory (napr. hrozba/riziko uvedené v STEEP alebo FMEA chýba v SWOT/Matici rizík, silná stránka v SWOT odporuje nízkemu hodnoteniu v inom nástroji, vysoké riziko nemá mitigačné opatrenie a pod.) a navrhni presnú opravu. Uveď aj silné synergie.`;
    return { systemInstruction, input };
  }

  const audienceHint =
    appProfile === "enterprise"
      ? "Primárny cieľ: exekutívne manažérske odporúčania pre vedenie podniku a správnu radu (dôraz na ROI, riziká, zodpovednosti, termíny), plus kvalitný odborný text aj pre internú dokumentáciu."
      : "Primárny cieľ: rozšírená akademická diskusia a interpretácia výsledkov do bakalárskej/diplomovej práce v trpnom rode (prepojenie zistení na teóriu a prax, formulácia argumentov na obhajobu), doplnená o praktické manažérske odporúčania.";

  const input =
    `ÚLOHA: Rozšírenie akademickej diskusie do záverečnej práce a formulácia manažérskych odporúčaní pre vedenie.\n` +
    `PROJEKT / SUBJEKT: ${topicOrCompany}\n` +
    `METÓDA: ${methodName} (${methodId})\n` +
    `REŽIM: ${audienceHint}\n` +
    (focusHint ? `DODATOČNÁ INŠTRUKCIA POUŽÍVATEĽA: ${focusHint}\n` : "") +
    `VÝSLEDKY METÓDY:\n${currentDigest || "Nie sú zadané detailné údaje."}\n` +
    (crossDigest ? `KONTEXT SÚVISIACICH METÓD V PROJEKTE:\n${crossDigest}\n` : "") +
    `Požiadavka: Priprav súvislú, vedecky aj manažérsky obhájiteľnú syntézu založenú na konkrétnych číslach a faktoch zo zadaných dát.`;
  return { systemInstruction, input };
}

function extractGeminiInteractionText(apiJson) {
  if (!apiJson || typeof apiJson !== "object") return "";
  if (typeof apiJson.output_text === "string" && apiJson.output_text.trim()) {
    return apiJson.output_text.trim();
  }
  const steps = Array.isArray(apiJson.steps) ? apiJson.steps : [];
  const collected = [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (!step || step.type !== "model_output" || !Array.isArray(step.content)) {
      if (collected.length > 0) break;
      continue;
    }
    const texts = step.content
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text);
    if (texts.length > 0) {
      collected.unshift(texts.join("\n"));
    }
  }
  if (collected.length > 0) {
    return collected.join("\n").trim();
  }
  if (Array.isArray(apiJson.outputs)) {
    const textOuts = apiJson.outputs
      .filter((o) => o && typeof o.text === "string")
      .map((o) => o.text);
    if (textOuts.length > 0) return textOuts.join("\n").trim();
  }
  return "";
}

function parseJsonSafe(rawText) {
  const txt = String(rawText || "").trim();
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    const fenced = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {}
    }
    const start = txt.indexOf("{");
    const end = txt.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(txt.slice(start, end + 1));
      } catch {}
    }
  }
  return null;
}

function sanitizeAdvisorResult(mode, parsed) {
  const obj = parsed && typeof parsed === "object" ? parsed : {};
  if (mode === "brainstorm") {
    const rawFactors = Array.isArray(obj.factors) ? obj.factors : [];
    return {
      summary: sanitizeText(obj.summary || "Vygenerované návrhy faktorov pripravené na vloženie do metódy.", 1200),
      suggestedSubtitle: sanitizeText(obj.suggestedSubtitle || "", 260),
      methodologyTip: sanitizeText(obj.methodologyTip || "", 800),
      factors: rawFactors.slice(0, 24).map((f, idx) => ({
        category: sanitizeText(f?.category || "factor", 64) || "factor",
        categoryLabel: sanitizeText(f?.categoryLabel || f?.category || "Faktor", 80),
        title: sanitizeText(f?.title || `Návrh faktora ${idx + 1}`, 240),
        detail: sanitizeText(f?.detail || "", 600),
        effectType: ["positive", "negative", "neutral"].includes(f?.effectType) ? f.effectType : "neutral",
        weight: clampNumber(f?.weight, 0.05, 1, 0.25),
        score: Math.round(clampNumber(f?.score, 1, 1000, 4)),
        secondaryScore: Math.round(clampNumber(f?.secondaryScore, 1, 100, 3)),
        detectionScore: Math.round(clampNumber(f?.detectionScore, 1, 10, 4)),
      })),
    };
  }

  if (mode === "contradictions") {
    const rawContradictions = Array.isArray(obj.contradictions) ? obj.contradictions : [];
    const rawSynergies = Array.isArray(obj.synergies) ? obj.synergies : [];
    const rawMethods = Array.isArray(obj.analyzedMethods) ? obj.analyzedMethods : [];
    return {
      consistencyScore: Math.round(clampNumber(obj.consistencyScore, 0, 100, 75)),
      verdict: sanitizeText(obj.verdict || "Kontrola logickej konzistencie bola dokončená.", 1200),
      analyzedMethods: rawMethods.slice(0, 15).map((m) => sanitizeText(m, 100)).filter(Boolean),
      contradictions: rawContradictions.slice(0, 12).map((c) => ({
        severity: ["high", "medium", "low"].includes(c?.severity) ? c.severity : "medium",
        methodsInvolved: sanitizeText(c?.methodsInvolved || "Medzimetódová väzba", 140),
        finding: sanitizeText(c?.finding || "", 800),
        recommendation: sanitizeText(c?.recommendation || "", 800),
      })),
      synergies: rawSynergies.slice(0, 10).map((s) => sanitizeText(s, 450)).filter(Boolean),
    };
  }

  const rawRecs = Array.isArray(obj.executiveRecommendations) ? obj.executiveRecommendations : [];
  const rawQuestions = Array.isArray(obj.defenseQuestions) ? obj.defenseQuestions : [];
  return {
    headline: sanitizeText(obj.headline || "AI Strategická a akademická syntéza", 240),
    academicDiscussion: sanitizeText(obj.academicDiscussion || "", 5000),
    executiveSummaryParagraph: sanitizeText(obj.executiveSummaryParagraph || "", 2000),
    executiveRecommendations: rawRecs.slice(0, 8).map((r) => ({
      title: sanitizeText(r?.title || "Odporúčanie", 200),
      rationale: sanitizeText(r?.rationale || "", 800),
      horizon: sanitizeText(r?.horizon || "Strednodobo (3–12 mes.)", 80),
      priority: ["Kritická", "Vysoká", "Stredná"].includes(r?.priority) ? r.priority : "Vysoká",
    })),
    defenseQuestions: rawQuestions.slice(0, 6).map((q) => ({
      question: sanitizeText(q?.question || "", 400),
      answerOutline: sanitizeText(q?.answerOutline || "", 800),
    })),
  };
}

export default async (request) => {
  const corsHeaders = buildCorsHeaders(request, { allowAppOrigin: true });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method !== "GET" && request.method !== "POST") {
    return jsonResponse({ ok: false, error: "Method Not Allowed." }, 405, corsHeaders);
  }

  const authSecret = getEnv("AUTH_TOKEN_SECRET").trim();
  if (!authSecret) {
    return jsonResponse(
      {
        ok: false,
        code: "AUTH_NOT_CONFIGURED",
        error: "Serverová autentifikácia nie je nakonfigurovaná.",
      },
      503,
      corsHeaders,
    );
  }

  try {
    const bearer = extractBearerToken(request);
    const sessionCheck = await verifySessionToken(bearer, authSecret);
    if (!sessionCheck.valid) {
      return jsonResponse(
        {
          ok: false,
          code: "AUTH_REQUIRED",
          error:
            sessionCheck.error ||
            "Pre využitie AI Strategického Konzultanta sa prosím prihláste do svojho účtu.",
        },
        401,
        corsHeaders,
      );
    }

    const sessionEmail = normalizeEmail(sessionCheck.payload.email);
    const sessionSub = String(sessionCheck.payload.sub || "").trim();
    const usersStore = getStore({ name: USERS_STORE_NAME, consistency: "strong" });
    const usersDb = await readOrSeedUsersDb(usersStore);

    if (
      sessionEmail &&
      Array.isArray(usersDb.deletedEmails) &&
      usersDb.deletedEmails.some((em) => normalizeEmail(em) === sessionEmail)
    ) {
      return jsonResponse(
        { ok: false, code: "AUTH_REQUIRED", error: "Používateľský účet bol odstránený." },
        401,
        corsHeaders,
      );
    }

    const currentUser =
      (usersDb.users || []).find(
        (u) =>
          (sessionSub && u.id === sessionSub) ||
          (sessionEmail && normalizeEmail(u.email) === sessionEmail),
      ) || null;

    if (!currentUser) {
      return jsonResponse(
        { ok: false, code: "AUTH_REQUIRED", error: "Používateľský účet sa nenašiel. Prihláste sa prosím znova." },
        401,
        corsHeaders,
      );
    }

    if (
      (sessionSub && currentUser.id && sessionSub !== currentUser.id) ||
      (sessionEmail && normalizeEmail(currentUser.email) !== sessionEmail)
    ) {
      return jsonResponse(
        { ok: false, code: "AUTH_REQUIRED", error: "Neplatná relácia používateľa. Prihláste sa prosím znova." },
        401,
        corsHeaders,
      );
    }

    const usageBlobKey = getAiUsageBlobKey(currentUser.id);
    if (!usageBlobKey) {
      return jsonResponse(
        { ok: false, code: "INVALID_USER", error: "Chýba platný identifikátor používateľa." },
        400,
        corsHeaders,
      );
    }

    const effectiveTier = await resolveAuthoritativeUserTier(currentUser);
    const dailyLimit = getAiDailyLimitForTier(effectiveTier);
    const todayUtc = new Date().toISOString().slice(0, 10);

    const usageStore = getStore({ name: AI_USAGE_STORE_NAME, consistency: "strong" });
    const storedUsage = await usageStore.get(usageBlobKey, { type: "json" });
    const usedToday =
      storedUsage && typeof storedUsage === "object" && storedUsage.date === todayUtc
        ? Math.max(0, Math.floor(Number(storedUsage.count) || 0))
        : 0;

    const currentQuota = buildQuotaSnapshot(effectiveTier, dailyLimit, usedToday, todayUtc);
    const geminiApiKey = getEnv("GEMINI_API_KEY").trim();

    if (request.method === "GET") {
      return jsonResponse(
        {
          ok: true,
          configured: Boolean(geminiApiKey),
          model: resolveGeminiModel(),
          quota: currentQuota,
        },
        200,
        corsHeaders,
      );
    }

    // POST /api/ai-advisor
    const rawText = await request.text();
    const byteLength = new TextEncoder().encode(rawText).byteLength;
    if (byteLength > MAX_AI_REQUEST_BYTES) {
      return jsonResponse(
        {
          ok: false,
          code: "PAYLOAD_TOO_LARGE",
          error: "Kontext pre AI konzultanta prekročil maximálnu veľkosť (96 KB).",
          quota: currentQuota,
        },
        413,
        corsHeaders,
      );
    }

    let body = null;
    try {
      body = rawText ? JSON.parse(rawText) : {};
    } catch {
      return jsonResponse(
        { ok: false, code: "INVALID_JSON", error: "Neplatný JSON formát požiadavky.", quota: currentQuota },
        400,
        corsHeaders,
      );
    }

    const mode = sanitizeText(body?.mode || "", 32).toLowerCase();
    if (!["brainstorm", "contradictions", "synthesis"].includes(mode)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_MODE",
          error: "Nepodporovaný režim AI konzultanta. Povolené sú: brainstorm, contradictions, synthesis.",
          quota: currentQuota,
        },
        400,
        corsHeaders,
      );
    }

    if (dailyLimit <= 0 || (Number.isFinite(dailyLimit) && usedToday >= dailyLimit)) {
      return jsonResponse(
        {
          ok: false,
          code: "DAILY_LIMIT_EXCEEDED",
          error:
            effectiveTier === "free"
              ? `Dosiahli ste dnešný denný limit pre balík Free (${dailyLimit} dopyty/deň). Zvýšte si limit na 30 dopytov/deň s EDU Pro alebo na neobmedzené dopyty s Enterprise Pro.`
              : `Dosiahli ste dnešný denný limit pre váš balík (${dailyLimit} dopytov/deň). Pre neobmedzené dopyty je k dispozícii Enterprise Pro.`,
          quota: currentQuota,
        },
        429,
        corsHeaders,
      );
    }

    if (!geminiApiKey) {
      return jsonResponse(
        {
          ok: false,
          code: "AI_SERVICE_UNCONFIGURED",
          error: "Serverová AI služba nie je momentálne nakonfigurovaná administrátorom.",
          quota: currentQuota,
        },
        503,
        corsHeaders,
      );
    }

    const model = resolveGeminiModel();
    const { systemInstruction, input } = buildPromptsForMode(mode, body || {});
    const schema = buildResponseSchema(mode);

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), GEMINI_API_TIMEOUT_MS) : null;
    let upstreamResp;
    let upstreamJson = null;

    try {
      upstreamResp = await fetch(GEMINI_INTERACTIONS_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": geminiApiKey,
          "Api-Revision": "2026-05-20",
        },
        body: JSON.stringify({
          model,
          store: false,
          system_instruction: systemInstruction,
          input,
          response_format: {
            type: "text",
            mime_type: "application/json",
            schema,
          },
        }),
        signal: controller ? controller.signal : undefined,
      });
      upstreamJson = await upstreamResp.json().catch(() => null);
    } catch (fetchErr) {
      const isAbort = fetchErr?.name === "AbortError";
      return jsonResponse(
        {
          ok: false,
          code: isAbort ? "AI_TIMEOUT" : "AI_UPSTREAM_UNREACHABLE",
          error: isAbort
            ? "AI konzultant nestihol odpovedať v časovom limite. Skúste požiadavku prosím znova."
            : "Nepodarilo sa spojiť so serverovou AI službou.",
          quota: currentQuota,
        },
        504,
        corsHeaders,
      );
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (!upstreamResp.ok) {
      return jsonResponse(
        {
          ok: false,
          code: "AI_UPSTREAM_ERROR",
          error: `Serverový AI poskytovateľ vrátil stav HTTP ${upstreamResp.status}. Dopyt nebol odpočítaný z vášho limitu.`,
          quota: currentQuota,
        },
        502,
        corsHeaders,
      );
    }

    const outputText = extractGeminiInteractionText(upstreamJson);
    const parsedOutput = parseJsonSafe(outputText);
    if (!parsedOutput || typeof parsedOutput !== "object") {
      return jsonResponse(
        {
          ok: false,
          code: "AI_INVALID_RESPONSE",
          error: "AI model nevrátil spracovateľnú štruktúrovanú odpoveď. Dopyt nebol odpočítaný z limitu.",
          quota: currentQuota,
        },
        502,
        corsHeaders,
      );
    }

    const sanitizedResult = sanitizeAdvisorResult(mode, parsedOutput);
    const nextUsedToday = usedToday + 1;

    await usageStore.setJSON(usageBlobKey, {
      userId: currentUser.id,
      email: normalizeEmail(currentUser.email),
      tier: effectiveTier,
      date: todayUtc,
      count: nextUsedToday,
      lastMode: mode,
      updatedAt: new Date().toISOString(),
    });

    const updatedQuota = buildQuotaSnapshot(effectiveTier, dailyLimit, nextUsedToday, todayUtc);

    return jsonResponse(
      {
        ok: true,
        mode,
        model,
        result: sanitizedResult,
        quota: updatedQuota,
      },
      200,
      corsHeaders,
    );
  } catch (err) {
    return jsonResponse(
      {
        ok: false,
        code: "AI_PROXY_INTERNAL_ERROR",
        error: "Vnútorná chyba AI proxy služby.",
      },
      500,
      corsHeaders,
    );
  }
};
