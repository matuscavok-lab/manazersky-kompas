import { getStore } from "https://esm.sh/@netlify/blobs@8.1.0";
import {
  LICENSE_STORE_NAME,
  PROJECTS_STORE_NAME,
  USERS_STORE_NAME,
  buildCorsHeaders,
  extractBearerToken,
  getEnv,
  getMaxProjectsForTier,
  getUserProjectsBlobKey,
  jsonResponse,
  normalizeEmail,
  normalizeTier,
  parseTimeMs,
  readOrSeedLicenseDb,
  readOrSeedUsersDb,
  verifySessionToken,
  verifySingleLicenseKey,
} from "./_shared/security.js";

const MAX_SYNC_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_TOMBSTONE_ENTRIES = 200;
const UNTOUCHED_DEFAULT_BASELINE_ISO = "2026-01-01T00:00:00.000Z";

function sanitizeProjectId(rawId) {
  const str = String(rawId || "").trim();
  if (!str || str.length > 96) return "";
  const cleaned = str.replace(/[^a-zA-Z0-9._-]/g, "");
  return cleaned === str ? cleaned : "";
}

function sanitizeIsoString(val, fallbackIso) {
  if (!val || typeof val !== "string") return fallbackIso;
  const ms = Date.parse(val);
  if (!Number.isFinite(ms)) return fallbackIso;
  return new Date(ms).toISOString();
}

function sanitizeMethodDataObject(rawData) {
  if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) {
    return {};
  }
  const clean = {};
  const entries = Object.entries(rawData);
  for (let i = 0; i < entries.length && i < 120; i += 1) {
    const [methodKey, methodVal] = entries[i];
    const safeKey = String(methodKey || "").trim().slice(0, 64);
    if (!safeKey) continue;
    if (methodVal && typeof methodVal === "object" && !Array.isArray(methodVal)) {
      clean[safeKey] = methodVal;
    }
  }
  return clean;
}

function sanitizeProjectRecord(raw, fallbackIso) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = sanitizeProjectId(raw.id);
  if (!id) return null;

  const isUntouchedDefault = raw.isUntouchedDefault === true && id === "proj_default";
  const defaultFallback = isUntouchedDefault ? UNTOUCHED_DEFAULT_BASELINE_ISO : fallbackIso;
  const createdAt = sanitizeIsoString(raw.createdAt, defaultFallback);
  const updatedAt = sanitizeIsoString(raw.updatedAt, createdAt || defaultFallback);
  const rawName = String(raw.name || "").trim().slice(0, 180);
  const rawMethod = String(raw.selectedMethodId || "swot").trim().slice(0, 64);

  const normalized = {
    id,
    name: rawName || "Bez názvu",
    createdAt,
    updatedAt,
    selectedMethodId: rawMethod || "swot",
    data: sanitizeMethodDataObject(raw.data),
  };

  if (isUntouchedDefault) {
    normalized.isUntouchedDefault = true;
  }

  return normalized;
}

function sanitizeDeletedMap(rawIds, rawMap, fallbackIso) {
  const map = {};
  if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
    for (const [rawId, rawTs] of Object.entries(rawMap)) {
      const id = sanitizeProjectId(rawId);
      if (!id) continue;
      map[id] = sanitizeIsoString(rawTs, fallbackIso);
    }
  }
  if (Array.isArray(rawIds)) {
    for (const rawId of rawIds) {
      const id = sanitizeProjectId(rawId);
      if (!id) continue;
      if (!map[id]) {
        map[id] = fallbackIso;
      }
    }
  }

  const entries = Object.entries(map).sort((a, b) => parseTimeMs(b[1]) - parseTimeMs(a[1]));
  const trimmed = {};
  for (let i = 0; i < entries.length && i < MAX_TOMBSTONE_ENTRIES; i += 1) {
    const [id, ts] = entries[i];
    trimmed[id] = ts;
  }
  return trimmed;
}

function mergeDeletedMaps(baseMap, incomingMap, fallbackIso) {
  const combined = { ...(baseMap || {}) };
  for (const [id, ts] of Object.entries(incomingMap || {})) {
    const safeId = sanitizeProjectId(id);
    if (!safeId) continue;
    const safeTs = sanitizeIsoString(ts, fallbackIso);
    if (!combined[safeId] || parseTimeMs(safeTs) >= parseTimeMs(combined[safeId])) {
      combined[safeId] = safeTs;
    }
  }
  return sanitizeDeletedMap([], combined, fallbackIso);
}

function normalizeStoredProjectsDoc(rawDoc, user, fallbackIso) {
  const safeEmail = normalizeEmail(user.email);
  if (
    !rawDoc ||
    typeof rawDoc !== "object" ||
    (rawDoc.userId && rawDoc.userId !== user.id && normalizeEmail(rawDoc.email) !== safeEmail)
  ) {
    return {
      schemaVersion: "1.0",
      userId: user.id,
      email: safeEmail,
      activeProjectId: "",
      updatedAt: fallbackIso,
      deletedAtMap: {},
      deletedProjectIds: [],
      projects: [],
    };
  }

  const docUpdated = sanitizeIsoString(rawDoc.updatedAt, fallbackIso);
  const deletedAtMap = sanitizeDeletedMap(rawDoc.deletedProjectIds, rawDoc.deletedAtMap, docUpdated);
  const byId = new Map();

  if (Array.isArray(rawDoc.projects)) {
    for (const item of rawDoc.projects) {
      const clean = sanitizeProjectRecord(item, docUpdated);
      if (!clean) continue;
      const deletedTs = deletedAtMap[clean.id];
      if (deletedTs && parseTimeMs(deletedTs) >= parseTimeMs(clean.updatedAt)) {
        continue;
      }
      const prev = byId.get(clean.id);
      if (!prev || parseTimeMs(clean.updatedAt) >= parseTimeMs(prev.updatedAt)) {
        byId.set(clean.id, clean);
      }
    }
  }

  let projects = Array.from(byId.values());
  if (projects.length > 1 && projects.some((p) => !p.isUntouchedDefault)) {
    projects = projects.filter((p) => !p.isUntouchedDefault);
  }

  const rawActiveId = sanitizeProjectId(rawDoc.activeProjectId);
  const activeProjectId = projects.some((p) => p.id === rawActiveId)
    ? rawActiveId
    : projects[0]?.id || "";

  return {
    schemaVersion: "1.0",
    userId: user.id,
    email: safeEmail,
    activeProjectId,
    updatedAt: docUpdated,
    deletedAtMap,
    deletedProjectIds: Object.keys(deletedAtMap).sort(),
    projects,
  };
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

export default async (request) => {
  const corsHeaders = buildCorsHeaders(request, { allowAppOrigin: true });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "PUT") {
    return jsonResponse({ ok: false, error: "Method Not Allowed." }, 405, corsHeaders);
  }

  const authSecret = getEnv("AUTH_TOKEN_SECRET").trim();
  if (!authSecret) {
    return jsonResponse(
      {
        ok: false,
        error: "Serverová autentifikácia (AUTH_TOKEN_SECRET) nie je nakonfigurovaná.",
      },
      503,
      corsHeaders,
    );
  }

  try {
    const bearer = extractBearerToken(request);
    const sessionCheck = await verifySessionToken(bearer, authSecret);
    if (!sessionCheck.valid) {
      return jsonResponse({ ok: false, error: sessionCheck.error }, 401, corsHeaders);
    }

    const sessionEmail = normalizeEmail(sessionCheck.payload.email);
    const sessionSub = String(sessionCheck.payload.sub || "").trim();
    const usersStore = getStore({ name: USERS_STORE_NAME, consistency: "strong" });
    const usersDb = await readOrSeedUsersDb(usersStore);

    const currentUser =
      (usersDb.users || []).find(
        (u) =>
          (sessionSub && u.id === sessionSub) ||
          (sessionEmail && normalizeEmail(u.email) === sessionEmail),
      ) || null;

    if (!currentUser) {
      return jsonResponse(
        { ok: false, error: "Používateľský účet sa nenašiel. Prihláste sa prosím znova." },
        401,
        corsHeaders,
      );
    }

    if (
      (sessionSub && currentUser.id && sessionSub !== currentUser.id) ||
      (sessionEmail && normalizeEmail(currentUser.email) !== sessionEmail)
    ) {
      return jsonResponse(
        { ok: false, error: "Neplatná relácia používateľa. Prihláste sa prosím znova." },
        401,
        corsHeaders,
      );
    }

    const blobKey = getUserProjectsBlobKey(currentUser.id);
    if (!blobKey) {
      return jsonResponse(
        { ok: false, error: "Chýba platný identifikátor používateľa pre synchronizáciu." },
        400,
        corsHeaders,
      );
    }

    const effectiveTier = await resolveAuthoritativeUserTier(currentUser);
    const maxProjectsNum = getMaxProjectsForTier(effectiveTier);
    const unlimitedProjects = !Number.isFinite(maxProjectsNum);
    const maxProjectsJson = unlimitedProjects ? null : maxProjectsNum;

    const nowIso = new Date().toISOString();
    const projectsStore = getStore({ name: PROJECTS_STORE_NAME, consistency: "strong" });
    const rawStored = await projectsStore.get(blobKey, { type: "json" });
    const existingDoc = normalizeStoredProjectsDoc(rawStored, currentUser, nowIso);

    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Cache-Control": "no-store, no-cache, must-revalidate",
        },
      });
    }

    if (request.method === "GET") {
      return jsonResponse(
        {
          ok: true,
          userId: currentUser.id,
          email: normalizeEmail(currentUser.email),
          accessTier: effectiveTier,
          maxProjects: maxProjectsJson,
          unlimitedProjects,
          activeProjectId: existingDoc.activeProjectId,
          projects: existingDoc.projects,
          deletedProjectIds: existingDoc.deletedProjectIds,
          deletedAtMap: existingDoc.deletedAtMap,
          updatedAt: existingDoc.updatedAt,
        },
        200,
        corsHeaders,
      );
    }

    // PUT /api/projects-sync
    const rawText = await request.text();
    const byteLength = new TextEncoder().encode(rawText).byteLength;
    if (byteLength > MAX_SYNC_PAYLOAD_BYTES) {
      return jsonResponse(
        {
          ok: false,
          code: "PAYLOAD_TOO_LARGE",
          error: "Dáta projektov prekročili povolenú veľkosť pre cloudovú synchronizáciu (max. 2 MB).",
        },
        413,
        corsHeaders,
      );
    }

    let body = null;
    try {
      body = rawText ? JSON.parse(rawText) : {};
    } catch {
      return jsonResponse({ ok: false, error: "Neplatný JSON formát požiadavky." }, 400, corsHeaders);
    }

    if (!body || typeof body !== "object" || !Array.isArray(body.projects)) {
      return jsonResponse(
        { ok: false, error: "Pole 'projects' je povinné a musí byť zoznam projektov." },
        400,
        corsHeaders,
      );
    }

    const incomingById = new Map();
    for (const rawProj of body.projects) {
      const clean = sanitizeProjectRecord(rawProj, nowIso);
      if (!clean) continue;
      const prev = incomingById.get(clean.id);
      if (!prev || parseTimeMs(clean.updatedAt) >= parseTimeMs(prev.updatedAt)) {
        incomingById.set(clean.id, clean);
      }
    }
    const incomingProjects = Array.from(incomingById.values());

    if (Number.isFinite(maxProjectsNum) && incomingProjects.length > maxProjectsNum) {
      return jsonResponse(
        {
          ok: false,
          code: "PROJECT_LIMIT_EXCEEDED",
          accessTier: effectiveTier,
          maxProjects: maxProjectsJson,
          unlimitedProjects: false,
          submittedCount: incomingProjects.length,
          error: `Prekročili ste maximálny počet projektov (${maxProjectsNum}) pre váš účet (${effectiveTier}).`,
        },
        403,
        corsHeaders,
      );
    }

    const incomingDeletedMap = sanitizeDeletedMap(
      body.deletedProjectIds,
      body.deletedAtMap,
      nowIso,
    );
    let mergedDeletedMap = mergeDeletedMaps(existingDoc.deletedAtMap, incomingDeletedMap, nowIso);

    // Ak bol projekt explicitne obnovený novším updatedAt než tombstone, odstránime starý tombstone
    for (const proj of incomingProjects) {
      const delTs = mergedDeletedMap[proj.id];
      if (delTs && parseTimeMs(proj.updatedAt) > parseTimeMs(delTs)) {
        delete mergedDeletedMap[proj.id];
      }
    }

    const mergedById = new Map();
    for (const srvProj of existingDoc.projects) {
      const delTs = mergedDeletedMap[srvProj.id];
      if (delTs && parseTimeMs(delTs) >= parseTimeMs(srvProj.updatedAt)) continue;
      mergedById.set(srvProj.id, srvProj);
    }

    for (const incProj of incomingProjects) {
      const delTs = mergedDeletedMap[incProj.id];
      if (delTs && parseTimeMs(delTs) >= parseTimeMs(incProj.updatedAt)) continue;
      const existing = mergedById.get(incProj.id);
      if (!existing || parseTimeMs(incProj.updatedAt) >= parseTimeMs(existing.updatedAt)) {
        mergedById.set(incProj.id, incProj);
      }
    }

    let mergedProjects = Array.from(mergedById.values());
    if (mergedProjects.length > 1 && mergedProjects.some((p) => !p.isUntouchedDefault)) {
      mergedProjects = mergedProjects.filter((p) => !p.isUntouchedDefault);
    }

    if (Number.isFinite(maxProjectsNum) && mergedProjects.length > maxProjectsNum) {
      const existingIds = new Set(existingDoc.projects.map((p) => p.id));
      const addsNewId = incomingProjects.some((p) => !existingIds.has(p.id) && !p.isUntouchedDefault);
      if (addsNewId) {
        return jsonResponse(
          {
            ok: false,
            code: "PROJECT_LIMIT_EXCEEDED",
            accessTier: effectiveTier,
            maxProjects: maxProjectsJson,
            unlimitedProjects: false,
            submittedCount: mergedProjects.length,
            error: `Po zlúčení s cloudom by počet projektov (${mergedProjects.length}) prekročil limit (${maxProjectsNum}) pre úroveň ${effectiveTier}.`,
          },
          403,
          corsHeaders,
        );
      }
      // Pri znížení licencie (downgrade) ponecháme maxProjects najnovšie upravených projektov
      mergedProjects = mergedProjects
        .slice()
        .sort((a, b) => parseTimeMs(b.updatedAt) - parseTimeMs(a.updatedAt))
        .slice(0, maxProjectsNum);
    }

    const requestedActiveId = sanitizeProjectId(body.activeProjectId);
    const resolvedActiveId = mergedProjects.some((p) => p.id === requestedActiveId)
      ? requestedActiveId
      : mergedProjects.some((p) => p.id === existingDoc.activeProjectId)
        ? existingDoc.activeProjectId
        : mergedProjects[0]?.id || "";

    const nextDoc = {
      schemaVersion: "1.0",
      userId: currentUser.id,
      email: normalizeEmail(currentUser.email),
      activeProjectId: resolvedActiveId,
      updatedAt: nowIso,
      deletedAtMap: mergedDeletedMap,
      deletedProjectIds: Object.keys(mergedDeletedMap).sort(),
      projects: mergedProjects,
    };

    await projectsStore.setJSON(blobKey, nextDoc);

    return jsonResponse(
      {
        ok: true,
        userId: currentUser.id,
        email: nextDoc.email,
        accessTier: effectiveTier,
        maxProjects: maxProjectsJson,
        unlimitedProjects,
        activeProjectId: nextDoc.activeProjectId,
        projects: nextDoc.projects,
        deletedProjectIds: nextDoc.deletedProjectIds,
        deletedAtMap: nextDoc.deletedAtMap,
        updatedAt: nextDoc.updatedAt,
      },
      200,
      corsHeaders,
    );
  } catch (err) {
    return jsonResponse(
      {
        ok: false,
        error: "Nepodarilo sa spracovať cloudovú synchronizáciu projektov.",
        detail: String(err?.message || err),
      },
      500,
      corsHeaders,
    );
  }
};

export const config = {
  path: ["/api/projects-sync"],
};
