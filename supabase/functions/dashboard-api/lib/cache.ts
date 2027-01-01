// ─── ReportCache (Postgres JSONB Snapshot Cache + Auto-Invalidation) ───

const CACHEABLE_ACTIONS = new Set([
  "listPeriode",
  "getUploadLog",
  "listMenuNotice",
  "listEfisiensiExcludeMetode",
  "getGabunganConfig",
  "listEfisiensi",
  "listEfisiensiDetail",
  "dashboardAnalisisCharts",
  "dashboardAnalisisDetail",
  "analisisTahunan",
  "laporanRekap",
  "recapJenisPengadaan",
  "listSandingan",
  "listRUP",
  "listRealisasi",
  "kpiDashboard",
  "dashboardOPD",
  "dashboardMetode",
  "dashboardStatus",
  "dashboardSumber",
  "dashboardPenyedia",
  "dashboardEfisiensi",
  "dashboardTren",
  "detailPaket",
  "unmatchedData",
  "listManualRUP",
  "listManualPagu",
]);

const MUTATING_ACTIONS = new Set([
  "deletePeriode",
  "deleteByLog",
  "uploadRUP",
  "uploadRealisasi",
  "importPaguLpse",
  "runMatching",
  "saveEfisiensiExcludeMetode",
  "saveMenuNotice",
  "saveManualPagu",
  "deleteManualPagu",
  "saveStatusOverride",
  "deleteStatusOverride",
  "manualMatchPaket",
  "unmergeAliasPaket",
  "splitKontrakGabungan",
  "unsplitKontrakGabungan",
  "updateSplitKontrakPagu",
  "addManualRUP",
  "deleteManualRUP",
  "saveGabunganConfig",
  "moveToGabungan",
  "restoreFromGabungan",
  "savePenyediaKategori",
  "importPenyediaCsv",
]);

const MAX_CACHE_BYTES = 2_000_000;
const PAGED_ACTIONS = new Set(["listSandingan", "listRUP", "listRealisasi", "listEfisiensiDetail", "detailPaket"]);
const STRIP_KEYS = new Set(["token", "access_token", "no_cache", "force_refresh", "client_version", "_ip", "_bearer_token", "_actor", "_actor_type"]);

function canonicalize(val: unknown): unknown {
  if (val === null || val === undefined) return undefined;
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  if (Array.isArray(val)) {
    return val.map(canonicalize).filter((v) => v !== undefined);
  }
  if (typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>)
      .filter(([k]) => !STRIP_KEYS.has(k))
      .sort(([a], [b]) => a.localeCompare(b));
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      const c = canonicalize(v);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return val;
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export class ReportCache {
  private schemaReady = false;
  private disabled = false;

  constructor(private sql: any) {}

  async ensureSchema(): Promise<boolean> {
    if (this.disabled) return false;
    if (this.schemaReady) return true;
    try {
      const chk = await this.sql`
        SELECT to_regclass('public.cache_state') IS NOT NULL AS has_state,
               to_regclass('public.report_cache') IS NOT NULL AS has_cache`;
      if (chk[0]?.has_state && chk[0]?.has_cache) {
        this.schemaReady = true;
        return true;
      }
      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS cache_state (
          state_key TEXT PRIMARY KEY,
          data_version BIGINT NOT NULL DEFAULT 1,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        INSERT INTO cache_state (state_key, data_version, updated_at)
        VALUES ('global', 1, NOW())
        ON CONFLICT (state_key) DO NOTHING;
        CREATE TABLE IF NOT EXISTS report_cache (
          cache_key TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          data_version BIGINT NOT NULL,
          payload JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_report_cache_ver ON report_cache (data_version);
      `);
      this.schemaReady = true;
      return true;
    } catch (e) {
      console.warn("[cache] Disabled (schema init failed):", e instanceof Error ? e.message : String(e));
      this.disabled = true;
      return false;
    }
  }

  isCacheable(action: string, payload: Record<string, any>): boolean {
    if (!CACHEABLE_ACTIONS.has(action)) return false;
    if (payload?.no_cache === true || payload?.force_refresh === true) return false;
    if (PAGED_ACTIONS.has(action) && Number(payload?.per_page ?? 50) > 200) return false;
    return true;
  }

  shouldInvalidate(action: string, payload: Record<string, any>, result: any): boolean {
    if (!MUTATING_ACTIONS.has(action)) return false;
    if (result?.status && result.status !== "success") return false;
    if (action === "uploadRUP" || action === "uploadRealisasi") {
      const chunk = Number(payload?.chunk_index ?? 0);
      const total = Number(payload?.total_chunks ?? 1);
      return chunk === 0 || chunk >= total - 1 || Boolean(result?.data?.is_last);
    }
    if (action === "importPaguLpse") {
      const chunk = Number(payload?.chunk_index ?? 0);
      const total = Number(payload?.total_chunks ?? 1);
      return chunk === 0 || chunk >= total - 1 || Number(result?.data?.filled ?? 0) > 0;
    }
    return true;
  }

  async getVersion(): Promise<number> {
    if (!(await this.ensureSchema())) return 1;
    try {
      const rows = await this.sql`SELECT data_version FROM cache_state WHERE state_key = 'global'`;
      if (rows.length > 0) return Number(rows[0].data_version ?? 1);
      await this.sql`
        INSERT INTO cache_state (state_key, data_version, updated_at)
        VALUES ('global', 1, NOW())
        ON CONFLICT (state_key) DO NOTHING`;
      return 1;
    } catch (e) {
      console.warn("[cache] getVersion error:", e instanceof Error ? e.message : String(e));
      return 1;
    }
  }

  async invalidate(): Promise<number> {
    if (!(await this.ensureSchema())) return 1;
    try {
      const rows = await this.sql`
        INSERT INTO cache_state (state_key, data_version, updated_at)
        VALUES ('global', 2, NOW())
        ON CONFLICT (state_key) DO UPDATE
        SET data_version = cache_state.data_version + 1, updated_at = NOW()
        RETURNING data_version`;
      const newVer = Number(rows[0]?.data_version ?? 2);
      await this.sql`DELETE FROM report_cache WHERE data_version < ${newVer}`;
      return newVer;
    } catch (e) {
      console.warn("[cache] invalidate error:", e instanceof Error ? e.message : String(e));
      return 1;
    }
  }

  private async makeKey(action: string, payload: Record<string, any>): Promise<string> {
    const clean = canonicalize({ ...payload, action });
    const hex = await sha256Hex(JSON.stringify(clean));
    return `${action}:v6:${hex.slice(0, 32)}`;
  }

  async get(action: string, payload: Record<string, any>): Promise<{ hit: boolean; version: number; value?: any }> {
    if (!(await this.ensureSchema())) return { hit: false, version: 1 };
    try {
      const key = await this.makeKey(action, payload);
      const rows = await this.sql`
        SELECT cs.data_version, rc.payload
        FROM cache_state cs
        LEFT JOIN report_cache rc
          ON rc.cache_key = ${key} AND rc.data_version = cs.data_version
        WHERE cs.state_key = 'global'
        LIMIT 1`;
      if (rows.length > 0) {
        const version = Number(rows[0].data_version ?? 1);
        if (rows[0]?.payload != null) {
          const parsed = typeof rows[0].payload === "string"
            ? JSON.parse(rows[0].payload)
            : rows[0].payload;
          return { hit: true, version, value: parsed };
        }
        return { hit: false, version };
      }
    } catch (e) {
      console.warn("[cache] get error:", e instanceof Error ? e.message : String(e));
    }
    return { hit: false, version: await this.getVersion() };
  }

  async set(action: string, payload: Record<string, any>, version: number, result: any): Promise<boolean> {
    if (this.disabled || result?.status !== "success") return false;
    try {
      const jsonStr = JSON.stringify(result);
      if (jsonStr.length > MAX_CACHE_BYTES) return false;
      const key = await this.makeKey(action, payload);
      await this.sql.unsafe(
        `INSERT INTO report_cache (cache_key, action, data_version, payload, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, NOW())
         ON CONFLICT (cache_key) DO UPDATE
         SET action = EXCLUDED.action,
             data_version = EXCLUDED.data_version,
             payload = EXCLUDED.payload,
             updated_at = NOW()`,
        [key, action, version, jsonStr],
      );
      return true;
    } catch (e) {
      console.warn("[cache] set error:", e instanceof Error ? e.message : String(e));
      return false;
    }
  }
}
