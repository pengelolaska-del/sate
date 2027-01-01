// ─── SecurityService (RLS lockdown, Rate Limiting, Audit Logs, Admin Users) ───
import { Api, ApiException } from "./api.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const MAX_AUTH_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

export function extractClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip");
  if (cfIp) return cfIp.trim().slice(0, 64);
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim().slice(0, 64);
  return "unknown";
}

export class SecurityService {
  private schemaReady = false;

  constructor(private sql: any) {}

  async ensureSchema(): Promise<boolean> {
    if (this.schemaReady) return true;
    try {
      const chk = await this.sql`
        SELECT to_regclass('public.admin_users') IS NOT NULL AS has_users,
               to_regclass('public.admin_audit_logs') IS NOT NULL AS has_logs,
               to_regclass('public.auth_rate_limits') IS NOT NULL AS has_rl,
               EXISTS (
                 SELECT 1 FROM pg_tables
                 WHERE schemaname = 'public' AND tablename = 'rup_records' AND rowsecurity = TRUE
               ) AS has_rls`;
      if (chk[0]?.has_users && chk[0]?.has_logs && chk[0]?.has_rl && chk[0]?.has_rls) {
        this.schemaReady = true;
        return true;
      }

      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS admin_users (
          id BIGSERIAL PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          nama TEXT,
          role TEXT NOT NULL DEFAULT 'admin',
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          created_by TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_login_at TIMESTAMPTZ
        );
        CREATE TABLE IF NOT EXISTS admin_audit_logs (
          id BIGSERIAL PRIMARY KEY,
          actor TEXT NOT NULL,
          actor_type TEXT NOT NULL,
          action TEXT NOT NULL,
          status TEXT NOT NULL,
          target TEXT,
          ip_address TEXT,
          detail JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON admin_audit_logs (created_at DESC);
        CREATE TABLE IF NOT EXISTS auth_rate_limits (
          rate_key TEXT PRIMARY KEY,
          attempts INT NOT NULL DEFAULT 0,
          first_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          locked_until TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        DO $$
        DECLARE t RECORD;
        BEGIN
          FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', t.tablename);
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated;', t.tablename);
          END LOOP;
        END $$;
      `);
      this.schemaReady = true;
      return true;
    } catch (e) {
      console.warn("[security] ensureSchema failed:", e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  async checkRateLimit(rateKey: string): Promise<void> {
    if (!(await this.ensureSchema())) return;
    const rows = await this.sql`
      SELECT attempts, locked_until
      FROM auth_rate_limits
      WHERE rate_key = ${rateKey}
      LIMIT 1`;
    if (rows.length > 0 && rows[0].locked_until) {
      const lockedUntil = new Date(rows[0].locked_until);
      if (lockedUntil.getTime() > Date.now()) {
        const minsLeft = Math.max(1, Math.ceil((lockedUntil.getTime() - Date.now()) / 60000));
        throw new ApiException(
          `Terlalu banyak percobaan login gagal. Coba lagi dalam ${minsLeft} menit.`,
          429,
        );
      }
    }
  }

  async recordAuthFailure(rateKey: string): Promise<void> {
    if (!(await this.ensureSchema())) return;
    try {
      await this.sql`
        INSERT INTO auth_rate_limits (rate_key, attempts, first_attempt_at, locked_until, updated_at)
        VALUES (${rateKey}, 1, NOW(), NULL, NOW())
        ON CONFLICT (rate_key) DO UPDATE SET
          attempts = CASE
            WHEN auth_rate_limits.first_attempt_at < NOW() - (${LOCK_MINUTES}::text || ' minutes')::interval THEN 1
            ELSE auth_rate_limits.attempts + 1
          END,
          first_attempt_at = CASE
            WHEN auth_rate_limits.first_attempt_at < NOW() - (${LOCK_MINUTES}::text || ' minutes')::interval THEN NOW()
            ELSE auth_rate_limits.first_attempt_at
          END,
          locked_until = CASE
            WHEN (
              CASE
                WHEN auth_rate_limits.first_attempt_at < NOW() - (${LOCK_MINUTES}::text || ' minutes')::interval THEN 1
                ELSE auth_rate_limits.attempts + 1
              END
            ) >= ${MAX_AUTH_ATTEMPTS} THEN NOW() + (${LOCK_MINUTES}::text || ' minutes')::interval
            ELSE NULL
          END,
          updated_at = NOW()`;
    } catch (e) {
      console.warn("[security] recordAuthFailure error:", e instanceof Error ? e.message : String(e));
    }
  }

  async clearRateLimit(rateKey: string): Promise<void> {
    if (!(await this.ensureSchema())) return;
    try {
      await this.sql`DELETE FROM auth_rate_limits WHERE rate_key = ${rateKey}`;
    } catch (_) {}
  }

  async logAudit(entry: {
    actor: string;
    actorType: string;
    action: string;
    status: string;
    target?: string | null;
    ip?: string | null;
    detail?: Record<string, any> | null;
  }): Promise<void> {
    if (!(await this.ensureSchema())) return;
    try {
      const detailStr = entry.detail ? JSON.stringify(entry.detail).slice(0, 4000) : null;
      await this.sql.unsafe(
        `INSERT INTO admin_audit_logs (actor, actor_type, action, status, target, ip_address, detail, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW())`,
        [
          String(entry.actor || "unknown").slice(0, 160),
          String(entry.actorType || "unknown").slice(0, 40),
          String(entry.action || "unknown").slice(0, 80),
          String(entry.status || "SUCCESS").slice(0, 20),
          entry.target ? String(entry.target).slice(0, 200) : null,
          entry.ip ? String(entry.ip).slice(0, 64) : null,
          detailStr,
        ],
      );
    } catch (e) {
      console.warn("[security] logAudit error:", e instanceof Error ? e.message : String(e));
    }
  }

  async listAuditLogs(p: Record<string, any>) {
    await this.ensureSchema();
    const limit = Math.max(1, Math.min(200, Number(p.limit ?? 80)));
    const rows = await this.sql`
      SELECT id, actor, actor_type, action, status, target, ip_address, detail, created_at
      FROM admin_audit_logs
      ORDER BY id DESC
      LIMIT ${limit}`;
    return Api.ok(rows.map((r: any) => ({ ...r, id: Number(r.id) })));
  }

  async listAdminUsers(_p: Record<string, any>) {
    await this.ensureSchema();
    const rows = await this.sql`
      SELECT id, email, nama, role, is_active, created_by, created_at, last_login_at
      FROM admin_users
      ORDER BY id ASC`;
    return Api.ok(rows.map((r: any) => ({ ...r, id: Number(r.id) })));
  }

  async createAdminUser(p: Record<string, any>) {
    await this.ensureSchema();
    const email = String(p.email ?? "").trim().toLowerCase();
    const password = String(p.password ?? "");
    const nama = String(p.nama ?? "").trim() || email.split("@")[0];
    const actor = String(p._actor ?? "Admin");

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new ApiException("Format email tidak valid.", 400);
    }
    if (password && password.length < 8) {
      throw new ApiException("Password minimal 8 karakter.", 400);
    }

    let authCreated = false;
    if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY && password) {
      const resp = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": SUPABASE_SERVICE_ROLE_KEY,
          "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        },
        body: JSON.stringify({
          email,
          password,
          email_confirm: true,
          app_metadata: { role: "admin" },
          user_metadata: { nama },
        }),
      });
      if (resp.ok) {
        authCreated = true;
      } else {
        const errBody = await resp.json().catch(() => ({}));
        const msg = String(errBody?.msg || errBody?.message || errBody?.error_description || "");
        if (!/already registered|already exists/i.test(msg)) {
          throw new ApiException(`Gagal mendaftarkan user ke Supabase Auth: ${msg || resp.status}`, 400);
        }
      }
    } else if (!password) {
      throw new ApiException("Password wajib diisi untuk membuat akun admin baru.", 400);
    }

    await this.sql`
      INSERT INTO admin_users (email, nama, role, is_active, created_by, created_at)
      VALUES (${email}, ${nama}, 'admin', TRUE, ${actor}, NOW())
      ON CONFLICT (email) DO UPDATE SET
        nama = COALESCE(NULLIF(EXCLUDED.nama, ''), admin_users.nama),
        is_active = TRUE`;

    return Api.ok(
      { email, nama, auth_created: authCreated },
      authCreated
        ? `Akun admin ${email} berhasil dibuat & diaktifkan.`
        : `Email ${email} sudah terdaftar di Supabase Auth dan diaktifkan sebagai Admin.`,
    );
  }

  async toggleAdminUser(p: Record<string, any>) {
    await this.ensureSchema();
    const id = Number(p.id ?? 0);
    const isActive = Boolean(p.is_active);
    const actor = String(p._actor ?? "").trim().toLowerCase();
    if (!id) throw new ApiException("ID admin tidak valid.", 400);

    const rows = await this.sql`SELECT id, email FROM admin_users WHERE id = ${id} LIMIT 1`;
    if (rows.length === 0) throw new ApiException("Admin tidak ditemukan.", 404);
    if (!isActive && actor && String(rows[0].email).toLowerCase() === actor) {
      throw new ApiException("Tidak bisa menonaktifkan akun yang sedang Anda gunakan sendiri.", 400);
    }

    await this.sql`UPDATE admin_users SET is_active = ${isActive} WHERE id = ${id}`;
    return Api.ok(
      { id, is_active: isActive },
      isActive ? "Admin diaktifkan kembali." : "Admin dinonaktifkan.",
    );
  }
}
