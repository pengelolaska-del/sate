// ─── DashboardAuth (Constant-Time Token + Supabase Auth JWT + Rate Limiting) ───
import { Api, ApiException } from "./api.ts";
import { SecurityService } from "./security.ts";

const ADMIN_TOKEN = Deno.env.get("DASHBOARD_ADMIN_TOKEN") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")
  ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY")
  ?? "";

export interface AuthContext {
  ok: boolean;
  actor: string;
  actorType: "supabase_auth" | "admin_token" | "anonymous";
  reason?: string;
  code?: number;
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

export function extractBearerOrPayloadToken(req: Request, payload: Record<string, any>): string {
  const authHeader = req.headers.get("authorization") ?? "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const pToken = String(payload?.access_token ?? payload?.token ?? "").trim();
  return pToken;
}

export class DashboardAuth {
  constructor(private sql?: any, private security?: SecurityService) {}

  private async verifySupabaseJwt(jwt: string): Promise<{ ok: boolean; email?: string; nama?: string; role?: string; reason?: string; code?: number }> {
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
      return { ok: false, reason: "Konfigurasi Supabase Auth server belum lengkap.", code: 500 };
    }
    try {
      const resp = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
        method: "GET",
        headers: {
          "apikey": SUPABASE_ANON_KEY,
          "Authorization": `Bearer ${jwt}`,
        },
      });
      if (!resp.ok) {
        return { ok: false, reason: "Sesi login kedaluwarsa atau tidak valid.", code: 401 };
      }
      const user = await resp.json();
      const email = String(user?.email ?? "").trim().toLowerCase();
      if (!email) return { ok: false, reason: "Akun tidak memiliki email.", code: 401 };

      const hasMetaAdmin = user?.app_metadata?.role === "admin";
      if (this.sql) {
        const rows = await this.sql`
          SELECT is_active, nama, role
          FROM admin_users
          WHERE LOWER(email) = LOWER(${email})
          LIMIT 1`;
        if (rows.length > 0) {
          if (!rows[0].is_active) {
            return { ok: false, reason: "Akun admin Anda telah dinonaktifkan.", code: 403 };
          }
          return { ok: true, email, nama: rows[0].nama ?? user?.user_metadata?.nama, role: rows[0].role ?? "admin" };
        }
        if (hasMetaAdmin) {
          await this.sql`
            INSERT INTO admin_users (email, nama, role, is_active, created_by, created_at)
            VALUES (${email}, ${user?.user_metadata?.nama ?? email.split("@")[0]}, 'admin', TRUE, 'supabase_metadata', NOW())
            ON CONFLICT (email) DO NOTHING`;
          return { ok: true, email, nama: user?.user_metadata?.nama, role: "admin" };
        }
        return { ok: false, reason: "Akun Anda tidak terdaftar sebagai Admin SATE.", code: 403 };
      }

      if (!hasMetaAdmin) {
        return { ok: false, reason: "Akun Anda tidak terdaftar sebagai Admin SATE.", code: 403 };
      }
      return { ok: true, email, role: "admin" };
    } catch (e) {
      console.warn("[auth] verifySupabaseJwt error:", e instanceof Error ? e.message : String(e));
      return { ok: false, reason: "Gagal memverifikasi sesi Auth.", code: 401 };
    }
  }

  async authenticate(token: string, ip = "unknown"): Promise<AuthContext> {
    const rateKey = `auth:${ip}`;
    if (!token) {
      return { ok: false, actor: "anonymous", actorType: "anonymous", reason: "Token atau sesi login wajib diisi.", code: 401 };
    }

    if (this.security) await this.security.checkRateLimit(rateKey);

    // 1. JWT path (Supabase Auth)
    if (token.split(".").length === 3) {
      const jwtRes = await this.verifySupabaseJwt(token);
      if (jwtRes.ok && jwtRes.email) {
        if (this.security) await this.security.clearRateLimit(rateKey);
        return { ok: true, actor: jwtRes.email, actorType: "supabase_auth" };
      }
      if (this.security) await this.security.recordAuthFailure(rateKey);
      return {
        ok: false,
        actor: "anonymous",
        actorType: "anonymous",
        reason: jwtRes.reason ?? "Token tidak valid.",
        code: jwtRes.code ?? 401,
      };
    }

    // 2. Constant-time legacy admin token fallback
    if (await constantTimeEqual(ADMIN_TOKEN, token)) {
      if (this.security) await this.security.clearRateLimit(rateKey);
      return { ok: true, actor: "Admin (Token)", actorType: "admin_token" };
    }

    if (this.security) await this.security.recordAuthFailure(rateKey);
    return { ok: false, actor: "anonymous", actorType: "anonymous", reason: "Token tidak valid.", code: 401 };
  }

  async verify(p: Record<string, any>, req?: Request) {
    const ip = String(p._ip ?? "unknown");
    const token = String(p._bearer_token ?? p.access_token ?? p.token ?? "").trim();
    const res = await this.authenticate(token, ip);
    if (!res.ok) {
      if (this.security) {
        await this.security.logAudit({
          actor: res.actor,
          actorType: res.actorType,
          action: "verifyToken",
          status: "DENIED",
          ip,
          detail: { reason: res.reason },
        });
      }
      return Api.error(res.reason ?? "Token tidak valid.", res.code ?? 401, { data: { valid: false } });
    }
    return Api.ok({ valid: true, actor: res.actor, actor_type: res.actorType });
  }

  async loginAdmin(p: Record<string, any>) {
    const ip = String(p._ip ?? "unknown");
    const rateKey = `auth:${ip}`;
    const email = String(p.email ?? "").trim().toLowerCase();
    const password = String(p.password ?? "");

    if (!email || !password) {
      throw new ApiException("Email dan password wajib diisi.", 400);
    }
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
      throw new ApiException("Supabase Auth belum dikonfigurasi pada server.", 500);
    }

    if (this.security) await this.security.checkRateLimit(rateKey);

    const resp = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ email, password }),
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.access_token) {
      if (this.security) {
        await this.security.recordAuthFailure(rateKey);
        await this.security.logAudit({
          actor: email,
          actorType: "supabase_auth",
          action: "loginAdmin",
          status: "DENIED",
          target: email,
          ip,
          detail: { reason: data?.error_description || data?.msg || "invalid_credentials" },
        });
      }
      return Api.error("Email atau password salah.", 401);
    }

    // Verify user is authorized in admin_users or app_metadata.role === 'admin'
    const jwtCheck = await this.verifySupabaseJwt(data.access_token);
    if (!jwtCheck.ok) {
      if (this.security) {
        await this.security.recordAuthFailure(rateKey);
        await this.security.logAudit({
          actor: email,
          actorType: "supabase_auth",
          action: "loginAdmin",
          status: "DENIED",
          target: email,
          ip,
          detail: { reason: jwtCheck.reason },
        });
      }
      return Api.error(jwtCheck.reason ?? "Akses ditolak.", jwtCheck.code ?? 403);
    }

    if (this.security) {
      await this.security.clearRateLimit(rateKey);
      if (this.sql) {
        await this.sql`UPDATE admin_users SET last_login_at = NOW() WHERE LOWER(email) = LOWER(${email})`;
      }
      await this.security.logAudit({
        actor: email,
        actorType: "supabase_auth",
        action: "loginAdmin",
        status: "SUCCESS",
        target: email,
        ip,
      });
    }

    return Api.ok({
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_in: Number(data.expires_in ?? 3600),
      expires_at: Number(data.expires_at ?? Math.floor(Date.now() / 1000) + Number(data.expires_in ?? 3600)),
      user: {
        id: data.user?.id,
        email,
        nama: jwtCheck.nama ?? data.user?.user_metadata?.nama ?? email.split("@")[0],
        role: jwtCheck.role ?? "admin",
      },
    }, "Login admin berhasil.");
  }

  async refreshAdminSession(p: Record<string, any>) {
    const refreshToken = String(p.refresh_token ?? "").trim();
    if (!refreshToken) throw new ApiException("Refresh token tidak ada.", 400);
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
      throw new ApiException("Supabase Auth belum dikonfigurasi pada server.", 500);
    }

    const resp = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.access_token) {
      return Api.error("Sesi telah berakhir. Silakan login ulang.", 401);
    }

    const jwtCheck = await this.verifySupabaseJwt(data.access_token);
    if (!jwtCheck.ok || !jwtCheck.email) {
      return Api.error(jwtCheck.reason ?? "Akses ditolak.", jwtCheck.code ?? 403);
    }

    return Api.ok({
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_in: Number(data.expires_in ?? 3600),
      expires_at: Number(data.expires_at ?? Math.floor(Date.now() / 1000) + Number(data.expires_in ?? 3600)),
      user: {
        id: data.user?.id,
        email: jwtCheck.email,
        nama: jwtCheck.nama ?? jwtCheck.email.split("@")[0],
        role: jwtCheck.role ?? "admin",
      },
    });
  }
}
