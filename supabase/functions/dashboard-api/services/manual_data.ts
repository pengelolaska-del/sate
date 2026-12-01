// ─── ManualDataService ─────────────────────────────────────────
// Handles: saveManualPagu, deleteManualPagu, saveStatusOverride,
//          deleteStatusOverride, searchRupCandidates, manualMatchPaket,
//          splitKontrakGabungan, unsplitKontrakGabungan, updateSplitKontrakPagu
import { Api, ApiException } from "../lib/api.ts";
import * as N from "../lib/normalizer.ts";

export class ManualDataService {
  constructor(private sql: any) {}

  // ── Pagu Manual ──────────────────────────────────────────────

  async saveManualPagu(p: Record<string, any>) {
    const kode_paket = String(p.kode_paket ?? "").trim();
    const pagu = Number(p.pagu_manual ?? p.pagu ?? 0);
    const nama_paket = String(p.nama_paket ?? "").trim();
    const nama_satker = String(p.nama_satker ?? "").trim();
    const keterangan = String(p.keterangan ?? "").trim()
      || (nama_paket ? (nama_satker ? `${nama_paket} (${nama_satker})` : nama_paket) : null);

    if (!kode_paket) throw new ApiException("kode_paket wajib diisi.");
    if (pagu <= 0) throw new ApiException("Pagu harus lebih dari 0.");

    const existing = await this.sql`SELECT id FROM manual_pagu WHERE kode_paket = ${kode_paket}`;
    if (existing.length > 0) {
      await this.sql`UPDATE manual_pagu
        SET pagu = ${pagu}, keterangan = ${keterangan}, updated_by = ${"Admin"}, updated_at = NOW()
        WHERE kode_paket = ${kode_paket}`;
    } else {
      await this.sql.unsafe(
        `INSERT INTO manual_pagu (kode_paket, pagu, keterangan, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [kode_paket, pagu, keterangan, "Admin"]
      );
    }
    return Api.ok({ kode_paket, pagu }, "Pagu manual berhasil disimpan.");
  }

  async deleteManualPagu(p: Record<string, any>) {
    const kode_paket = String(p.kode_paket ?? "").trim();
    if (!kode_paket) throw new ApiException("kode_paket wajib diisi.");
    await this.sql`DELETE FROM manual_pagu WHERE kode_paket = ${kode_paket}`;
    return Api.ok({ kode_paket }, "Pagu manual berhasil dihapus.");
  }

  // ── Status Override ──────────────────────────────────────────

  async saveStatusOverride(p: Record<string, any>) {
    const kode_rup = String(p.kode_rup ?? "").trim();
    const override_type = String(p.override_type ?? "").trim();
    const keterangan = String(p.keterangan ?? "").trim() || null;

    if (!kode_rup) throw new ApiException("kode_rup wajib diisi.");
    if (!["Dibatalkan", "Manual"].includes(override_type)) {
      throw new ApiException("override_type harus 'Dibatalkan' atau 'Manual'.");
    }

    const kode_paket_manual = String(p.kode_paket_manual ?? "").trim() || null;
    const nama_paket_manual = String(p.nama_paket_manual ?? "").trim() || null;
    const nama_penyedia_manual = String(p.nama_penyedia_manual ?? "").trim() || null;
    const nilai_kontrak_manual = p.nilai_kontrak_manual != null ? Number(p.nilai_kontrak_manual) : null;
    const status_manual = String(p.status_manual ?? "Selesai").trim() || "Selesai";

    if (override_type === "Manual" && (!nilai_kontrak_manual || nilai_kontrak_manual <= 0)) {
      throw new ApiException("Nilai kontrak manual harus lebih dari 0 untuk tipe Manual.");
    }

    const existing = await this.sql`SELECT id FROM status_overrides WHERE kode_rup = ${kode_rup}`;
    if (existing.length > 0) {
      await this.sql`UPDATE status_overrides SET
        override_type = ${override_type}, keterangan = ${keterangan},
        kode_paket_manual = ${kode_paket_manual}, nama_paket_manual = ${nama_paket_manual},
        nama_penyedia_manual = ${nama_penyedia_manual}, nilai_kontrak_manual = ${nilai_kontrak_manual},
        status_manual = ${status_manual}, updated_at = NOW()
        WHERE kode_rup = ${kode_rup}`;
    } else {
      await this.sql.unsafe(
        `INSERT INTO status_overrides
         (kode_rup, override_type, keterangan, kode_paket_manual, nama_paket_manual,
          nama_penyedia_manual, nilai_kontrak_manual, status_manual, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())`,
        [kode_rup, override_type, keterangan, kode_paket_manual, nama_paket_manual,
         nama_penyedia_manual, nilai_kontrak_manual, status_manual]
      );
    }
    return Api.ok({ kode_rup, override_type }, "Override status berhasil disimpan.");
  }

  async deleteStatusOverride(p: Record<string, any>) {
    const kode_rup = String(p.kode_rup ?? "").trim();
    if (!kode_rup) throw new ApiException("kode_rup wajib diisi.");
    await this.sql`DELETE FROM status_overrides WHERE kode_rup = ${kode_rup}`;
    return Api.ok({ kode_rup }, "Override status berhasil dihapus.");
  }

  // ── Search RUP Candidates (untuk manual match) ───────────────

  async searchRupCandidates(p: Record<string, any>) {
    const keyword = String(p.keyword ?? "").trim();
    const kode_satker = String(p.kode_satker ?? "").trim() || null;
    const periode = String(p.periode ?? "").trim() || null;
    const perPage = Math.min(50, Math.max(1, Number(p.per_page ?? 25)));

    const terms = keyword.length >= 2 ? N.keywords(keyword) : [];
    const conditions: string[] = [];
    const params: any[] = [];
    let idx = 1;

    if (periode) { conditions.push(`periode = $${idx}`); params.push(periode); idx++; }
    else {
      // Ambil periode terbaru
      const latest = await this.sql`SELECT MAX(periode) AS p FROM rup_records`;
      const latestPeriode = latest[0]?.p;
      if (latestPeriode) { conditions.push(`periode = $${idx}`); params.push(latestPeriode); idx++; }
    }
    if (kode_satker) { conditions.push(`kode_satker = $${idx}`); params.push(kode_satker); idx++; }
    if (terms.length > 0) {
      const orParts = terms.map(() => { const r = `nama_paket ILIKE $${idx}`; idx++; return r; });
      conditions.push(`(${orParts.join(" OR ")})`);
      params.push(...terms.map((t: string) => `%${t}%`));
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = await this.sql.unsafe(
      `SELECT kode_rup, nama_paket, nama_satker, kode_satker, pagu, metode_pengadaan, jenis_pengadaan
       FROM rup_records ${where} ORDER BY pagu DESC LIMIT $${idx}`,
      [...params, perPage]
    );

    return Api.ok({
      items: rows.map((r: any) => ({
        kode_rup: r.kode_rup, nama_paket: r.nama_paket, nama_satker: r.nama_satker,
        kode_satker: r.kode_satker, pagu: Number(r.pagu),
        metode_pengadaan: r.metode_pengadaan, jenis_pengadaan: r.jenis_pengadaan,
      })),
    });
  }

  // ── Manual Match (tautkan realisasi ke kode_rup tertentu) ────

  async manualMatchPaket(p: Record<string, any>) {
    const kode_paket = String(p.kode_paket ?? "").trim();
    const kode_rup = String(p.kode_rup ?? "").trim();
    const periode = String(p.periode ?? "").trim();

    if (!kode_paket || !kode_rup) throw new ApiException("kode_paket dan kode_rup wajib diisi.");

    // Update kode_rup di realisasi_records
    if (periode) {
      await this.sql`UPDATE realisasi_records SET kode_rup = ${kode_rup}
        WHERE kode_paket = ${kode_paket} AND periode = ${periode}`;
    } else {
      await this.sql`UPDATE realisasi_records SET kode_rup = ${kode_rup}
        WHERE kode_paket = ${kode_paket}`;
    }

    // Re-run matching untuk periode ini
    try {
      const pr = periode || (await this.sql`SELECT MAX(periode) AS p FROM realisasi_records`)[0]?.p;
      if (pr) await this.sql`SELECT * FROM run_matching(${pr})`;
    } catch (e) {
      console.error("Re-matching after manual match failed:", e);
    }

    return Api.ok({ kode_paket, kode_rup }, "Paket berhasil ditautkan ke RUP dan matching diperbarui.");
  }

  // ── Split / Unsplit Kontrak Gabungan ─────────────────────────

  async splitKontrakGabungan(p: Record<string, any>) {
    const kode_paket = String(p.kode_paket ?? "").trim();
    const kode_rup = String(p.kode_rup ?? "").trim();
    const periode = String(p.periode ?? "").trim() || null;

    if (!kode_paket || !kode_rup) throw new ApiException("kode_paket dan kode_rup wajib diisi.");

    // Cek apakah sudah ada di manual_pagu (pakai pagu dari sana)
    const existing = await this.sql`SELECT pagu FROM manual_pagu WHERE kode_paket = ${kode_paket}`;
    const pagu = existing.length > 0 ? Number(existing[0].pagu) : 0;
    const sumber = pagu > 0 ? "Manual" : "Kosong";

    // Cek apakah kontrak_splits sudah ada
    const inSplit = await this.sql`SELECT id FROM kontrak_splits WHERE kode_paket = ${kode_paket}`;
    if (inSplit.length > 0) {
      await this.sql`UPDATE kontrak_splits SET kode_rup = ${kode_rup}, periode = ${periode}, pagu = ${pagu}, sumber_pagu = ${sumber}, updated_at = NOW()
        WHERE kode_paket = ${kode_paket}`;
    } else {
      await this.sql.unsafe(
        `INSERT INTO kontrak_splits (kode_paket, kode_rup, periode, pagu, sumber_pagu, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW())`,
        [kode_paket, kode_rup, periode, pagu, sumber]
      );
    }

    return Api.ok({ kode_paket, kode_rup, pagu }, "Kontrak berhasil dipisahkan dari grup gabungan.");
  }

  async unsplitKontrakGabungan(p: Record<string, any>) {
    const kode_paket = String(p.kode_paket ?? "").trim();
    if (!kode_paket) throw new ApiException("kode_paket wajib diisi.");
    await this.sql`DELETE FROM kontrak_splits WHERE kode_paket = ${kode_paket}`;
    return Api.ok({ kode_paket }, "Kontrak berhasil digabung kembali ke grup kode RUP asal.");
  }

  async updateSplitKontrakPagu(p: Record<string, any>) {
    const kode_paket = String(p.kode_paket ?? "").trim();
    const pagu = Number(p.pagu ?? 0);
    if (!kode_paket) throw new ApiException("kode_paket wajib diisi.");
    if (pagu < 0) throw new ApiException("Pagu tidak boleh negatif.");

    const existing = await this.sql`SELECT id FROM kontrak_splits WHERE kode_paket = ${kode_paket}`;
    if (existing.length === 0) throw new ApiException("Kontrak split tidak ditemukan.");

    await this.sql`UPDATE kontrak_splits
      SET pagu = ${pagu}, sumber_pagu = ${"Manual"}, updated_at = NOW()
      WHERE kode_paket = ${kode_paket}`;

    return Api.ok({ kode_paket, pagu }, "Pagu kontrak split berhasil diperbarui.");
  }
}
