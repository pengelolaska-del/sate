// Supabase Edge Function: dashboard-api
// Converted from Laravel PHP backend to Deno/TypeScript
// Single RPC endpoint: POST {action, ...payload}

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import postgres from "https://deno.land/x/postgresjs@v3.4.5/mod.js";

// ─── Import modules ───────────────────────────────────────────
import { Api, ApiException } from "./lib/api.ts";
import { ReportCache } from "./lib/cache.ts";
import { SecurityService, extractClientIp } from "./lib/security.ts";
import { DashboardAuth, extractBearerOrPayloadToken } from "./lib/auth.ts";
import { PeriodeService } from "./services/periode.ts";
import { UploadService } from "./services/upload.ts";
import { MatchingService } from "./services/matching.ts";
import { ListingService } from "./services/listing.ts";
import { DashboardQueryService } from "./services/dashboard_query.ts";
import { SandinganService } from "./services/sandingan.ts";
import { AnalisisService } from "./services/analisis.ts";
import { RekapService } from "./services/rekap.ts";
import { MenuNoticeService } from "./services/menu_notice.ts";
import { ManualDataService } from "./services/manual_data.ts";
import { PenyediaService } from "./services/penyedia.ts";

// ─── Database connection ──────────────────────────────────────
const DATABASE_URL = Deno.env.get("SUPABASE_DB_URL")
  ?? Deno.env.get("DATABASE_URL")
  ?? "";

const sql = postgres(DATABASE_URL, { max: 5 });
const reportCache = new ReportCache(sql);
const securitySvc = new SecurityService(sql);

function shouldAuditAction(action: string, p: Record<string, any>): boolean {
  if (action === "uploadRUP" || action === "uploadRealisasi" || action === "importPaguLpse") {
    const chunk = Number(p.chunk_index ?? 0);
    const total = Number(p.total_chunks ?? 1);
    return chunk === 0 || chunk >= total - 1;
  }
  return true;
}

function summarizeAuditTarget(p: Record<string, any>): string | null {
  const t = p.periode ?? p.kode_paket ?? p.kode_rup ?? p.email ?? p.nama_file ?? null;
  return t ? String(t).slice(0, 200) : null;
}

function summarizeAuditDetail(action: string, p: Record<string, any>, result: any): Record<string, any> | null {
  const out: Record<string, any> = {};
  if (p.periode) out.periode = p.periode;
  if (p.kode_paket) out.kode_paket = p.kode_paket;
  if (p.kode_rup) out.kode_rup = p.kode_rup;
  if (p.email) out.email = p.email;
  if (p.nama_file) out.nama_file = p.nama_file;
  if (p.total_chunks && Number(p.total_chunks) > 1) {
    out.chunk = `${Number(p.chunk_index ?? 0) + 1}/${p.total_chunks}`;
  }
  if (result?.message) out.message = String(result.message).slice(0, 200);
  if (Object.keys(out).length === 0) out.action = action;
  return out;
}

// ─── Action registry ──────────────────────────────────────────
// [handlerFn, requiresAdmin]
type ActionEntry = [(p: Record<string, any>) => Promise<any>, boolean];

function buildActions(sql: any, auth: DashboardAuth): Record<string, ActionEntry> {
  const periodes = new PeriodeService(sql);
  const matchingSvc = new MatchingService(sql);
  const uploadSvc = new UploadService(sql, matchingSvc);
  const listingSvc = new ListingService(sql, periodes);
  const dashboardQuery = new DashboardQueryService(sql, periodes);
  const sandinganSvc = new SandinganService(sql, periodes);
  const analisisSvc = new AnalisisService(sql, periodes, sandinganSvc);
  const rekapSvc = new RekapService(sql, periodes, sandinganSvc);
  const menuNotice = new MenuNoticeService(sql);
  const manualData = new ManualDataService(sql, matchingSvc);
  const penyediaSvc = new PenyediaService(sql, periodes);

  return {
    verifyToken:         [p => auth.verify(p),                    false],
    loginAdmin:          [p => auth.loginAdmin(p),                false],
    refreshAdminSession: [p => auth.refreshAdminSession(p),       false],
    listAuditLogs:       [p => securitySvc.listAuditLogs(p),      true],
    listAdminUsers:      [p => securitySvc.listAdminUsers(p),     true],
    createAdminUser:     [p => securitySvc.createAdminUser(p),    true],
    toggleAdminUser:     [p => securitySvc.toggleAdminUser(p),    true],
    clearCache:          [async () => { const v = await reportCache.invalidate(); return Api.ok({ data_version: v }, "Cache berhasil dibersihkan."); }, true],
    listPeriode:        [p => periodes.listPeriode(p),           false],
    getUploadLog:       [p => periodes.getUploadLog(p),          false],
    deletePeriode:      [p => periodes.deletePeriode(p),         true],
    deleteByLog:        [p => periodes.deleteByLog(p),           true],

    uploadRUP:          [p => uploadSvc.uploadRup(p),            true],
    uploadRealisasi:    [p => uploadSvc.uploadRealisasi(p),      true],
    importPaguLpse:     [p => uploadSvc.importPaguLpse(p),       true],
    runMatching:        [p => matchingSvc.handleRun(p),          true],

    listRUP:            [p => listingSvc.listRup(p),             false],
    listRealisasi:      [p => listingSvc.listRealisasi(p),       false],

    kpiDashboard:       [p => dashboardQuery.kpi(p),             false],
    dashboardOPD:       [p => dashboardQuery.opd(p),             false],
    dashboardMetode:    [p => dashboardQuery.metode(p),          false],
    dashboardStatus:    [p => dashboardQuery.status(p),          false],
    dashboardSumber:    [p => dashboardQuery.sumber(p),          false],
    dashboardPenyedia:  [p => dashboardQuery.penyedia(p),        false],
    dashboardEfisiensi: [p => dashboardQuery.efisiensi(p),       false],
    dashboardTren:      [p => dashboardQuery.tren(p),            false],
    detailPaket:        [p => dashboardQuery.detailPaket(p),     false],

    listSandingan:      [p => sandinganSvc.list(p),              false],

    listEfisiensi:            [p => analisisSvc.listEfisiensi(p),           false],
    listEfisiensiDetail:      [p => analisisSvc.listEfisiensiDetail(p),     false],
    dashboardAnalisisCharts:  [p => analisisSvc.charts(p),                  false],
    dashboardAnalisisDetail:  [p => analisisSvc.analisisDetail(p),          false],
    listEfisiensiExcludeMetode: [p => analisisSvc.listExcludeMetode(p),     false],
    saveEfisiensiExcludeMetode: [p => analisisSvc.saveExcludeMetode(p),     true],
    listManualPagu:           [p => analisisSvc.listManualPagu(p),          false],
    analisisTahunan:          [p => analisisSvc.analisisTahunan(p),         false],

    laporanRekap:             [p => rekapSvc.laporanRekap(p),              false],
    recapJenisPengadaan:      [p => rekapSvc.recapJenisPengadaan(p),       false],

    listMenuNotice:     [p => menuNotice.list(p),                false],
    saveMenuNotice:     [p => menuNotice.save(p),                true],

    saveManualPagu:         [p => manualData.saveManualPagu(p),         true],
    deleteManualPagu:       [p => manualData.deleteManualPagu(p),       true],
    saveStatusOverride:     [p => manualData.saveStatusOverride(p),     true],
    deleteStatusOverride:   [p => manualData.deleteStatusOverride(p),   true],
    searchRupCandidates:       [p => manualData.searchRupCandidates(p),       false],
    searchRealisasiCandidates: [p => manualData.searchRealisasiCandidates(p), false],
    manualMatchPaket:          [p => manualData.manualMatchPaket(p),          true],
    unmergeAliasPaket:         [p => manualData.unmergeAliasPaket(p),         true],
    splitKontrakGabungan:      [p => manualData.splitKontrakGabungan(p),      true],
    unsplitKontrakGabungan:    [p => manualData.unsplitKontrakGabungan(p),    true],
    updateSplitKontrakPagu:    [p => manualData.updateSplitKontrakPagu(p),    true],
    unmatchedData:             [p => manualData.unmatchedData(p),             false],
    listManualRUP:             [p => manualData.listManualRUP(p),             false],
    addManualRUP:              [p => manualData.addManualRUP(p),              true],
    deleteManualRUP:           [p => manualData.deleteManualRUP(p),           true],
    getGabunganConfig:         [p => manualData.getGabunganConfig(p),         false],
    saveGabunganConfig:        [p => manualData.saveGabunganConfig(p),        true],
    moveToGabungan:            [p => manualData.moveToGabungan(p),            true],
    restoreFromGabungan:       [p => manualData.restoreFromGabungan(p),       true],

    listPenyediaAdmin:         [p => penyediaSvc.list(p),                    true],
    savePenyediaKategori:      [p => penyediaSvc.saveKategori(p),            true],
    importPenyediaCsv:         [p => penyediaSvc.importCsv(p),               true],
  };
}

// ─── CORS headers ─────────────────────────────────────────────
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-client-info, apikey",
  "Access-Control-Expose-Headers": "X-SATE-Cache, X-SATE-Data-Version",
  "Content-Type": "application/json",
};

// ─── Main handler ─────────────────────────────────────────────
serve(async (req: Request) => {
  // CORS preflight
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify(Api.error("Method not allowed", 405)), {
      status: 405, headers: CORS_HEADERS,
    });
  }

  try {
    const text = await req.text();
    const payload = JSON.parse(text);
    const action = String(payload.action ?? "");
    const clientIp = extractClientIp(req);
    const bearerOrToken = extractBearerOrPayloadToken(req, payload);

    // Strip any client-supplied internal fields before auth
    delete payload._actor;
    delete payload._actor_type;
    delete payload._ip;
    delete payload._bearer_token;
    payload._ip = clientIp;
    if (bearerOrToken) payload._bearer_token = bearerOrToken;

    await securitySvc.ensureSchema();
    const authSvc = new DashboardAuth(sql, securitySvc);
    const actions = buildActions(sql, authSvc);
    const entry = actions[action];

    if (!entry) {
      return new Response(
        JSON.stringify(Api.error(`Action belum tersedia: ${action}`, 400)),
        { status: 200, headers: CORS_HEADERS },
      );
    }

    const [handler, adminOnly] = entry;

    if (adminOnly) {
      const authCtx = await authSvc.authenticate(bearerOrToken, clientIp);
      if (!authCtx.ok) {
        await securitySvc.logAudit({
          actor: authCtx.actor,
          actorType: authCtx.actorType,
          action,
          status: "DENIED",
          target: summarizeAuditTarget(payload),
          ip: clientIp,
          detail: { reason: authCtx.reason },
        });
        return new Response(
          JSON.stringify(Api.error(authCtx.reason ?? "Token tidak valid.", authCtx.code ?? 401)),
          { status: 200, headers: CORS_HEADERS },
        );
      }
      payload._actor = authCtx.actor;
      payload._actor_type = authCtx.actorType;
    }

    if (reportCache.isCacheable(action, payload)) {
      const cached = await reportCache.get(action, payload);
      if (cached.hit) {
        return new Response(
          JSON.stringify({ ...cached.value, data_version: cached.version, cache_status: "HIT" }),
          {
            status: 200,
            headers: {
              ...CORS_HEADERS,
              "X-SATE-Cache": "HIT",
              "X-SATE-Data-Version": String(cached.version),
            },
          },
        );
      }

      const result = await handler(payload);
      await reportCache.set(action, payload, cached.version, result);
      return new Response(
        JSON.stringify({ ...result, data_version: cached.version, cache_status: "MISS" }),
        {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            "X-SATE-Cache": "MISS",
            "X-SATE-Data-Version": String(cached.version),
          },
        },
      );
    }

    const result = await handler(payload);
    if (adminOnly && shouldAuditAction(action, payload)) {
      await securitySvc.logAudit({
        actor: String(payload._actor ?? "Admin"),
        actorType: String(payload._actor_type ?? "unknown"),
        action,
        status: result?.status === "success" ? "SUCCESS" : "ERROR",
        target: summarizeAuditTarget(payload),
        ip: clientIp,
        detail: summarizeAuditDetail(action, payload, result),
      });
    }
    const dataVersion = reportCache.shouldInvalidate(action, payload, result)
      ? await reportCache.invalidate()
      : await reportCache.getVersion();
    return new Response(
      JSON.stringify({ ...result, data_version: dataVersion, cache_status: "BYPASS" }),
      {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "X-SATE-Cache": "BYPASS",
          "X-SATE-Data-Version": String(dataVersion),
        },
      },
    );
  } catch (e) {
    if (e instanceof ApiException) {
      return new Response(
        JSON.stringify(Api.error(e.message, e.apiCode)),
        { status: 200, headers: CORS_HEADERS },
      );
    }
    const errMsg = e instanceof Error ? e.message : String(e);
    const errStack = e instanceof Error ? e.stack : "";
    console.error("dashboard-api error:", errMsg, errStack);
    return new Response(
      JSON.stringify(Api.error(errMsg + (errStack ? " | " + errStack.split("\n").slice(0, 3).join(" ") : ""), 500)),
      { status: 200, headers: CORS_HEADERS },
    );
  }
});
