// ─── ManualDataService ─────────────────────────────────────────
// Handles: saveManualPagu, deleteManualPagu, saveStatusOverride,
//          deleteStatusOverride, searchRupCandidates, searchRealisasiCandidates,
//          manualMatchPaket, splitKontrakGabungan, unsplitKontrakGabungan,
//          updateSplitKontrakPagu, unmatchedData, listManualRUP,
//          addManualRUP, deleteManualRUP
import { Api, ApiException } from "../lib/api.ts";
import * as N from "../lib/normalizer.ts";
import { MatchingService } from "./matching.ts";

export class ManualDataService {
  constructor(private sql: any, private matching: MatchingService) {}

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

    const actor = String(p._actor || "Admin").slice(0, 120);
    const existing = await this.sql`SELECT id FROM manual_pagu WHERE kode_paket = ${kode_paket}`;
    if (existing.length > 0) {
      await this.sql`UPDATE manual_pagu
        SET pagu = ${pagu}, keterangan = ${keterangan}, updated_by = ${actor}, updated_at = NOW()
        WHERE kode_paket = ${kode_paket}`;
    } else {
      await this.sql.unsafe(
        `INSERT INTO manual_pagu (kode_paket, pagu, keterangan, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [kode_paket, pagu, keterangan, actor]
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
    if (!["Dibatalkan", "Tidak Dilaksanakan", "Catatan", "Manual"].includes(override_type)) {
      throw new ApiException("override_type harus 'Dibatalkan', 'Tidak Dilaksanakan', 'Catatan', atau 'Manual'.");
    }

    const kode_paket_manual = String(p.kode_paket_manual ?? "").trim() || null;
    const nama_paket_manual = String(p.nama_paket_manual ?? "").trim() || null;
    const nama_penyedia_manual = String(p.nama_penyedia_manual ?? "").trim() || null;
    const nilai_kontrak_manual = p.nilai_kontrak_manual != null ? Number(p.nilai_kontrak_manual) : null;
    const status_manual = String(p.status_manual ?? "Selesai").trim() || "Selesai";

    // Jika memilih paket Realisasi asli ("Sandingkan dengan Paket Realisasi"),
    // tautkan langsung di realisasi_records + kode_rup_aliases + run_matching agar tidak duplikat.
    if (override_type === "Manual" && kode_paket_manual) {
      return await this.manualMatchPaket({
        kode_paket: kode_paket_manual,
        kode_rup,
        periode: p.periode ?? null,
      });
    }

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
    let kode_satker = String(p.kode_satker ?? "").trim() || null;
    let nama_satker = String(p.nama_satker ?? "").trim() || null;
    const kode_paket = String(p.kode_paket ?? "").trim() || null;
    const periode = String(p.periode ?? "").trim() || null;
    const perPage = Math.min(50, Math.max(1, Number(p.per_page ?? 25)));

    let targetPeriode = periode;
    if (!targetPeriode) {
      const latest = await this.sql`SELECT MAX(periode) AS p FROM rup_records`;
      targetPeriode = latest[0]?.p ?? null;
    }

    if (!kode_satker && kode_paket) {
      const ref = targetPeriode
        ? await this.sql`SELECT kode_satker, nama_satker FROM realisasi_records WHERE kode_paket = ${kode_paket} AND periode = ${targetPeriode} LIMIT 1`
        : await this.sql`SELECT kode_satker, nama_satker FROM realisasi_records WHERE kode_paket = ${kode_paket} ORDER BY periode DESC LIMIT 1`;
      if (ref.length > 0) {
        kode_satker = String(ref[0].kode_satker ?? "").trim() || null;
        nama_satker = nama_satker || (String(ref[0].nama_satker ?? "").trim() || null);
      }
    }

    const terms = keyword.length >= 2 ? N.keywords(keyword) : [];
    const conditions: string[] = [];
    const params: any[] = [];
    let idx = 1;

    if (targetPeriode) {
      conditions.push(`periode = $${idx}`); params.push(targetPeriode); idx++;
    }
    if (kode_satker) {
      conditions.push(`TRIM(COALESCE(kode_satker, '')) = $${idx}`); params.push(kode_satker); idx++;
    } else if (nama_satker) {
      conditions.push(`LOWER(TRIM(COALESCE(nama_satker, ''))) = LOWER($${idx})`); params.push(nama_satker); idx++;
    }
    if (terms.length > 0) {
      const orParts = terms.map(() => {
        const r = `(nama_paket ILIKE $${idx} OR kode_rup ILIKE $${idx})`;
        idx++;
        return r;
      });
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

  // ── Search Realisasi Candidates (untuk Hubungkan Realisasi) ──

  async searchRealisasiCandidates(p: Record<string, any>) {
    const keyword = String(p.keyword ?? "").trim();
    let kode_satker = String(p.kode_satker ?? "").trim() || null;
    let nama_satker = String(p.nama_satker ?? "").trim() || null;
    const target_kode_rup = String(p.target_kode_rup ?? p.kode_rup ?? "").trim() || null;
    const periode = String(p.periode ?? "").trim() || null;
    const includeMatched = [true, "true", "1", 1].includes(p.include_matched ?? true);
    const perPage = Math.min(100, Math.max(1, Number(p.per_page ?? 30)));

    let pr = periode;
    if (!pr) {
      const latest = await this.sql`SELECT MAX(periode) AS p FROM realisasi_records`;
      pr = latest[0]?.p ?? null;
    }
    if (!pr) return Api.ok({ items: [] });

    if (!kode_satker && target_kode_rup) {
      const ref = await this.sql`
        SELECT kode_satker, nama_satker FROM rup_records
        WHERE TRIM(kode_rup) = ${target_kode_rup} AND periode = ${pr}
        LIMIT 1`;
      if (ref.length > 0) {
        kode_satker = String(ref[0].kode_satker ?? "").trim() || null;
        nama_satker = nama_satker || (String(ref[0].nama_satker ?? "").trim() || null);
      }
    }

    const terms = keyword.length >= 2 ? N.keywords(keyword) : [];
    const conditions: string[] = [`r.periode = $1`];
    const params: any[] = [pr];
    let idx = 2;

    if (!includeMatched) {
      conditions.push(`m.matching_id IS NULL`);
    }
    if (kode_satker) {
      conditions.push(`TRIM(COALESCE(r.kode_satker, '')) = $${idx}`);
      params.push(kode_satker);
      idx++;
    } else if (nama_satker) {
      conditions.push(`LOWER(TRIM(COALESCE(r.nama_satker, ''))) = LOWER($${idx})`);
      params.push(nama_satker);
      idx++;
    }
    if (terms.length > 0) {
      const termClauses = terms.map(() => {
        const c = `(COALESCE(r.nama_paket,'') ILIKE $${idx} OR COALESCE(r.kode_paket,'') ILIKE $${idx} OR COALESCE(r.kode_rup,'') ILIKE $${idx} OR COALESCE(r.nama_penyedia,'') ILIKE $${idx})`;
        idx++;
        return c;
      });
      conditions.push(`(${termClauses.join(" AND ")})`);
      params.push(...terms.map((t: string) => `%${t}%`));
    }

    const where = `WHERE ${conditions.join(" AND ")}`;
    const rows = await this.sql.unsafe(
      `SELECT r.kode_paket, r.kode_rup, r.nama_paket, r.nama_satker, r.kode_satker,
              r.nama_penyedia, r.nilai_kontrak, r.status_paket, r.metode_pengadaan,
              r.sumber_transaksi, r.periode,
              (m.matching_id IS NULL) AS is_unmatched
       FROM realisasi_records r
       LEFT JOIN matching_results m
         ON m.periode = r.periode AND m.kode_paket = r.kode_paket AND m.status_matching = 'MATCHED'
       ${where}
       ORDER BY (CASE WHEN m.matching_id IS NULL THEN 0 ELSE 1 END),
                (CASE WHEN COALESCE(TRIM(r.kode_rup),'') <> '' THEN 0 ELSE 1 END),
                r.nilai_kontrak DESC
       LIMIT $${idx}`,
      [...params, perPage]
    );

    return Api.ok({
      items: rows.map((r: any) => ({
        kode_paket: r.kode_paket,
        kode_rup: r.kode_rup ?? "",
        nama_paket: r.nama_paket ?? "",
        nama_satker: r.nama_satker ?? "",
        kode_satker: r.kode_satker ?? "",
        nama_penyedia: r.nama_penyedia ?? "",
        nilai_kontrak: Number(r.nilai_kontrak),
        status_paket: r.status_paket ?? "",
        metode_pengadaan: r.metode_pengadaan ?? "",
        sumber_transaksi: r.sumber_transaksi ?? "",
        periode: r.periode,
        is_unmatched: !!r.is_unmatched,
      })),
    });
  }

  // ── Manual Match (tautkan realisasi ke kode_rup baru + simpan alias) ──

  async manualMatchPaket(p: Record<string, any>) {
    const kode_paket = String(p.kode_paket ?? "").trim();
    const kode_rup = String(p.kode_rup ?? "").trim();
    const periodeParam = String(p.periode ?? "").trim();

    if (!kode_paket || !kode_rup) throw new ApiException("kode_paket dan kode_rup wajib diisi.");

    // Tentukan periode target
    let targetPeriodes: string[] = [];
    if (periodeParam) {
      targetPeriodes = [periodeParam];
    } else {
      const prRows = await this.sql`
        SELECT DISTINCT periode FROM rup_records WHERE TRIM(kode_rup) = ${kode_rup} ORDER BY periode DESC`;
      if (prRows.length > 0) {
        targetPeriodes = prRows.map((r: any) => String(r.periode));
      } else {
        const latest = await this.sql`
          SELECT MAX(periode) AS p FROM realisasi_records WHERE kode_paket = ${kode_paket}`;
        if (latest[0]?.p) targetPeriodes = [String(latest[0].p)];
      }
    }

    // Validasi bahwa RUP dan Realisasi berasal dari OPD/Satker yang sama
    const rupMeta = await this.sql`
      SELECT kode_satker, nama_satker FROM rup_records
      WHERE TRIM(kode_rup) = ${kode_rup}
        ${targetPeriodes.length > 0 ? this.sql`AND periode = ANY(${targetPeriodes})` : this.sql``}
      ORDER BY periode DESC LIMIT 1`;
    const realMeta = await this.sql`
      SELECT kode_satker, nama_satker FROM realisasi_records
      WHERE kode_paket = ${kode_paket}
        ${targetPeriodes.length > 0 ? this.sql`AND periode = ANY(${targetPeriodes})` : this.sql``}
      ORDER BY periode DESC LIMIT 1`;
    if (rupMeta.length > 0 && realMeta.length > 0) {
      const ksRup = String(rupMeta[0].kode_satker ?? "").trim();
      const ksReal = String(realMeta[0].kode_satker ?? "").trim();
      if (ksRup && ksReal && ksRup !== ksReal) {
        throw new ApiException(
          `Tidak dapat menghubungkan paket dari OPD/Satker berbeda: RUP (${rupMeta[0].nama_satker || ksRup}) vs Realisasi (${realMeta[0].nama_satker || ksReal}).`
        );
      }
    }

    // Ambil kode_rup lama dari realisasi_records untuk disimpan ke kode_rup_aliases (histori penggabungan)
    const oldRows = await this.sql`
      SELECT DISTINCT COALESCE(TRIM(kode_rup), '') AS kode_rup
      FROM realisasi_records
      WHERE kode_paket = ${kode_paket}
        ${targetPeriodes.length > 0 ? this.sql`AND periode = ANY(${targetPeriodes})` : this.sql``}`;
    let savedAliasFrom: string | null = null;
    for (const or of oldRows) {
      const oldKr = String(or.kode_rup ?? "").trim();
      const aliasKey = oldKr && !oldKr.includes(";") ? oldKr : `PKT:${kode_paket}`;
      if (aliasKey !== kode_rup) {
        const hasRupAsli = oldKr
          ? await this.sql`SELECT 1 FROM rup_records WHERE TRIM(kode_rup) = ${oldKr} AND periode = ANY(${targetPeriodes}) LIMIT 1`
          : [];
        if (hasRupAsli.length === 0) {
          const existsAlias = await this.sql`
            SELECT id FROM kode_rup_aliases WHERE TRIM(kode_rup_lama) = ${aliasKey} AND TRIM(kode_rup_baru) = ${kode_rup}`;
          if (existsAlias.length === 0) {
            await this.sql`
              INSERT INTO kode_rup_aliases (kode_rup_lama, kode_rup_baru, created_at)
              VALUES (${aliasKey}, ${kode_rup}, NOW())`;
          }
          savedAliasFrom = oldKr || kode_paket;
        }
      }
    }

    // Update kode_rup pada realisasi_records untuk periode target
    if (targetPeriodes.length > 0) {
      await this.sql`
        UPDATE realisasi_records SET kode_rup = ${kode_rup}
        WHERE kode_paket = ${kode_paket} AND periode = ANY(${targetPeriodes})`;
    } else {
      await this.sql`
        UPDATE realisasi_records SET kode_rup = ${kode_rup}
        WHERE kode_paket = ${kode_paket}`;
    }

    // Bersihkan status_overrides jika sebelumnya RUP target di-override
    await this.sql`DELETE FROM status_overrides WHERE kode_rup = ${kode_rup}`;

    // Jalankan matching ulang + rebuild aggregate untuk periode yang terdampak
    let lastMatch: any = null;
    for (const pr of targetPeriodes) {
      try {
        lastMatch = await this.matching.run(pr);
        const [th, bl] = pr.split("-").map(Number);
        if (th && bl) await this.matching.buildAggregate(pr, bl, th);
      } catch (e) {
        console.error(`Re-matching after manualMatchPaket (${pr}) failed:`, e);
      }
    }

    return Api.ok(
      { kode_paket, kode_rup, kode_rup_lama: savedAliasFrom, periodes: targetPeriodes, matching: lastMatch },
      savedAliasFrom
        ? `Paket berhasil dihubungkan ke RUP ${kode_rup} (histori & alias dari ${savedAliasFrom} disimpan).`
        : `Paket berhasil ditautkan ke RUP ${kode_rup} dan matching diperbarui.`
    );
  }

  async unmergeAliasPaket(p: Record<string, any>) {
    const kode_rup = String(p.kode_rup ?? "").trim();
    const kode_rup_lama = String(p.kode_rup_lama ?? "").trim();
    const kode_paket = String(p.kode_paket ?? "").trim();
    const periodeParam = String(p.periode ?? "").trim();

    if (!kode_rup) throw new ApiException("kode_rup wajib diisi.");

    const aliases = kode_rup_lama
      ? await this.sql`SELECT id, kode_rup_lama, kode_rup_baru FROM kode_rup_aliases WHERE TRIM(kode_rup_baru) = ${kode_rup} AND TRIM(kode_rup_lama) = ${kode_rup_lama}`
      : await this.sql`SELECT id, kode_rup_lama, kode_rup_baru FROM kode_rup_aliases WHERE TRIM(kode_rup_baru) = ${kode_rup}`;

    const restoreVal = (rawLama: string): string | null => {
      const s = String(rawLama ?? "").trim();
      return !s || s.startsWith("PKT:") ? null : s;
    };

    const restoreRup = aliases.length > 0 ? restoreVal(aliases[0].kode_rup_lama) : restoreVal(kode_rup_lama);

    if (aliases.length > 0) {
      const ids = aliases.map((a: any) => a.id);
      await this.sql`DELETE FROM kode_rup_aliases WHERE id = ANY(${ids})`;
    }

    if (kode_paket) {
      if (periodeParam) {
        await this.sql`UPDATE realisasi_records SET kode_rup = ${restoreRup} WHERE kode_paket = ${kode_paket} AND periode = ${periodeParam}`;
      } else {
        await this.sql`UPDATE realisasi_records SET kode_rup = ${restoreRup} WHERE kode_paket = ${kode_paket}`;
      }
    } else if (periodeParam) {
      await this.sql`UPDATE realisasi_records SET kode_rup = ${restoreRup} WHERE TRIM(kode_rup) = ${kode_rup} AND periode = ${periodeParam}`;
    } else {
      await this.sql`UPDATE realisasi_records SET kode_rup = ${restoreRup} WHERE TRIM(kode_rup) = ${kode_rup}`;
    }

    const periodesToRun = periodeParam
      ? [periodeParam]
      : (await this.sql`SELECT DISTINCT periode FROM rup_records WHERE TRIM(kode_rup) = ${kode_rup} ORDER BY periode DESC`).map((r: any) => String(r.periode));

    for (const pr of periodesToRun) {
      await this.matching.run(pr);
      const [th, bl] = pr.split("-").map(Number);
      if (th && bl) await this.matching.buildAggregate(pr, bl, th);
    }

    return Api.ok({ kode_rup, restored_kode_rup: restoreRup, periodes: periodesToRun }, "Penggabungan RUP berhasil dilepas.");
  }

  // ── Split / Unsplit Kontrak Gabungan ─────────────────────────

  async splitKontrakGabungan(p: Record<string, any>) {
    const kode_paket = String(p.kode_paket ?? "").trim();
    const kode_rup = String(p.kode_rup ?? "").trim();
    const periode = String(p.periode ?? "").trim() || null;

    if (!kode_paket || !kode_rup) throw new ApiException("kode_paket dan kode_rup wajib diisi.");

    const existing = await this.sql`SELECT pagu FROM manual_pagu WHERE kode_paket = ${kode_paket}`;
    const pagu = existing.length > 0 ? Number(existing[0].pagu) : 0;
    const sumber = pagu > 0 ? "Manual" : "Kosong";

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

  // ── Unmatched Data (Kualitas Data & Fallback Modal) ──────────

  async unmatchedData(p: Record<string, any>) {
    let periode = String(p.periode ?? "").trim() || null;
    if (!periode) {
      const latest = await this.sql`SELECT MAX(periode) AS p FROM rup_records`;
      periode = latest[0]?.p ?? null;
    }
    if (!periode) {
      return Api.ok({
        matching_rate: 0, total_realisasi: 0, total_matched: 0,
        total_unmatched_rup: 0, total_unmatched_realisasi: 0,
        unmatched_rup: [], unmatched_realisasi: [],
        total_kode_rup_banyak_paket: 0, kode_rup_banyak_paket: [],
        total_realisasi_banyak_rup: 0, realisasi_banyak_rup: [],
        relasi_rekap_satker: [], enums: {},
      });
    }

    const perPage = Math.min(500, Math.max(1, Number(p.per_page ?? 200)));
    const satkers = N.satkerList(p.kode_satker ?? null);

    const aggRows = await this.sql`
      SELECT
        (SELECT count(*) FROM realisasi_records WHERE periode = ${periode}) AS total_realisasi,
        (SELECT count(*) FROM matching_results WHERE periode = ${periode} AND status_matching = 'MATCHED') AS total_matched`;
    const totalRealisasi = Number(aggRows[0]?.total_realisasi ?? 0);
    const totalMatched = Number(aggRows[0]?.total_matched ?? 0);
    const matchingRate = totalRealisasi > 0 ? Math.round((totalMatched / totalRealisasi) * 10000) / 100 : 0;

    // Unmatched RUP
    const umRupAll = await this.sql`
      SELECT r.kode_rup, r.kode_satker, r.nama_satker, r.nama_paket, r.metode_pengadaan, r.jenis_pengadaan, r.pagu
      FROM rup_records r
      WHERE r.periode = ${periode}
        AND NOT EXISTS (
          SELECT 1 FROM matching_results m
          WHERE m.periode = r.periode AND TRIM(COALESCE(m.kode_rup,'')) = TRIM(COALESCE(r.kode_rup,'')) AND m.status_matching = 'MATCHED'
        )
      ORDER BY r.pagu DESC`;

    const overrideRows = await this.sql`SELECT * FROM status_overrides`;
    const ovMap: Record<string, any> = {};
    for (const o of overrideRows) ovMap[String(o.kode_rup).trim()] = o;

    const umRupFiltered = umRupAll.filter((r: any) => {
      if (satkers.length > 0 && !satkers.includes(String(r.kode_satker))) return false;
      if (p.metode_pengadaan_rup && r.metode_pengadaan !== p.metode_pengadaan_rup) return false;
      if (p.jenis_pengadaan_rup && N.jenisRupLabel(r.jenis_pengadaan) !== p.jenis_pengadaan_rup) return false;
      return true;
    });

    const umRupItems = umRupFiltered.slice(0, perPage).map((r: any) => {
      const kr = String(r.kode_rup ?? "").trim();
      const ov = ovMap[kr] ?? null;
      return {
        kode_rup: kr,
        kode_satker: r.kode_satker,
        nama_satker: r.nama_satker,
        nama_paket_rup: r.nama_paket,
        metode_pengadaan_rup: r.metode_pengadaan,
        jenis_pengadaan_rup: N.jenisRupLabel(r.jenis_pengadaan),
        pagu_rup: Number(r.pagu),
        is_manual_status: !!ov,
        override_type: ov?.override_type ?? null,
        keterangan_override: ov?.keterangan ?? null,
        kode_paket: ov?.kode_paket_manual ?? null,
        nama_paket_realisasi: ov?.nama_paket_manual ?? null,
        nama_penyedia: ov?.nama_penyedia_manual ?? null,
        nilai_kontrak: ov?.nilai_kontrak_manual != null ? Number(ov.nilai_kontrak_manual) : null,
        status_realisasi: ov?.status_manual ?? null,
      };
    });

    // Unmatched Realisasi (prioritaskan yang memiliki kode_rup & nilai kontrak terbesar)
    const umRealAll = await this.sql`
      SELECT r.kode_paket, r.kode_rup, r.kode_satker, r.nama_satker, r.nama_paket,
             r.nama_penyedia, r.metode_pengadaan, r.jenis_pengadaan, r.sumber_transaksi,
             r.status_paket, r.nilai_kontrak
      FROM realisasi_records r
      WHERE r.periode = ${periode}
        AND NOT EXISTS (
          SELECT 1 FROM matching_results m
          WHERE m.periode = r.periode AND m.kode_paket = r.kode_paket AND m.status_matching = 'MATCHED'
        )
      ORDER BY (CASE WHEN COALESCE(TRIM(r.kode_rup),'') <> '' THEN 0 ELSE 1 END), r.nilai_kontrak DESC`;

    const umRealFiltered = umRealAll.filter((r: any) => {
      if (satkers.length > 0 && !satkers.includes(String(r.kode_satker))) return false;
      if (p.sumber_transaksi && r.sumber_transaksi !== p.sumber_transaksi) return false;
      if (p.metode_pengadaan && r.metode_pengadaan !== p.metode_pengadaan) return false;
      if (p.jenis_pengadaan && r.jenis_pengadaan !== p.jenis_pengadaan) return false;
      return true;
    });

    const umRealItems = umRealFiltered.slice(0, perPage).map((r: any) => ({
      kode_paket: r.kode_paket,
      kode_rup: r.kode_rup ?? "",
      kode_satker: r.kode_satker,
      nama_satker: r.nama_satker,
      nama_paket_realisasi: r.nama_paket ?? "",
      nama_penyedia: r.nama_penyedia ?? "",
      metode_pengadaan: r.metode_pengadaan ?? "",
      jenis_pengadaan: r.jenis_pengadaan ?? "",
      sumber_transaksi: r.sumber_transaksi ?? "",
      status_paket: r.status_paket ?? "",
      nilai_kontrak: Number(r.nilai_kontrak),
    }));

    // Audit relasi kode_rup
    const realAll = await this.sql`
      SELECT kode_paket, kode_rup, kode_satker, nama_satker, nama_paket, status_paket, nilai_kontrak
      FROM realisasi_records WHERE periode = ${periode} AND COALESCE(TRIM(kode_rup),'') <> ''`;

    const rupNameRows = await this.sql`SELECT kode_rup, nama_paket FROM rup_records WHERE periode = ${periode}`;
    const rupNames: Record<string, string> = {};
    for (const rr of rupNameRows) rupNames[String(rr.kode_rup).trim()] = rr.nama_paket ?? "";

    const byRup: Record<string, any[]> = {};
    const realBanyakRup: any[] = [];
    const rekapSatker: Record<string, any> = {};

    for (const r of realAll) {
      if (satkers.length > 0 && !satkers.includes(String(r.kode_satker))) continue;
      const parts = N.splitKodeRup(r.kode_rup);
      if (parts.length > 1) {
        realBanyakRup.push({
          kode_paket: r.kode_paket,
          nama_paket_realisasi: r.nama_paket ?? "",
          nama_satker: r.nama_satker ?? "",
          nilai_kontrak: Number(r.nilai_kontrak),
          jumlah_rup: parts.length,
          daftar_kode_rup: parts,
        });
        const sk = String(r.kode_satker ?? "");
        rekapSatker[sk] ??= { nama_satker: r.nama_satker, jumlah_kode_rup_banyak_paket: 0, jumlah_realisasi_banyak_rup: 0, total_kasus: 0 };
        rekapSatker[sk].jumlah_realisasi_banyak_rup++;
        rekapSatker[sk].total_kasus++;
      }
      for (const kr of parts) (byRup[kr] ??= []).push(r);
    }

    const rupBanyakPaket: any[] = [];
    for (const [kr, list] of Object.entries(byRup)) {
      if (list.length <= 1) continue;
      rupBanyakPaket.push({
        kode_rup: kr,
        nama_paket_rup: rupNames[kr] || null,
        nama_satker: list[0].nama_satker ?? "",
        jumlah_paket: list.length,
        daftar_paket: list.map((x: any) => ({
          kode_paket: x.kode_paket,
          status_paket: x.status_paket,
          nilai_kontrak: Number(x.nilai_kontrak),
        })),
      });
      const sk = String(list[0].kode_satker ?? "");
      rekapSatker[sk] ??= { nama_satker: list[0].nama_satker, jumlah_kode_rup_banyak_paket: 0, jumlah_realisasi_banyak_rup: 0, total_kasus: 0 };
      rekapSatker[sk].jumlah_kode_rup_banyak_paket++;
      rekapSatker[sk].total_kasus++;
    }

    // Enums
    const satkerMap: Record<string, { k: string; n: string }> = {};
    for (const r of umRupAll) satkerMap[r.kode_satker] ??= { k: r.kode_satker, n: r.nama_satker };
    for (const r of umRealAll) satkerMap[r.kode_satker] ??= { k: r.kode_satker, n: r.nama_satker };

    return Api.ok({
      matching_rate: matchingRate,
      total_realisasi: totalRealisasi,
      total_matched: totalMatched,
      total_unmatched_rup: umRupFiltered.length,
      total_unmatched_realisasi: umRealFiltered.length,
      unmatched_rup: umRupItems,
      unmatched_realisasi: umRealItems,
      total_kode_rup_banyak_paket: rupBanyakPaket.length,
      kode_rup_banyak_paket: rupBanyakPaket.slice(0, 300),
      total_realisasi_banyak_rup: realBanyakRup.length,
      realisasi_banyak_rup: realBanyakRup.slice(0, 300),
      relasi_rekap_satker: Object.values(rekapSatker).sort((a: any, b: any) => b.total_kasus - a.total_kasus),
      enums: {
        metode_pengadaan_rup: [...new Set(umRupAll.map((r: any) => r.metode_pengadaan).filter(Boolean))].sort(),
        jenis_pengadaan_rup: [...new Set(umRupAll.map((r: any) => N.jenisRupLabel(r.jenis_pengadaan)).filter(Boolean))].sort(),
        sumber_transaksi: [...new Set(umRealAll.map((r: any) => r.sumber_transaksi).filter(Boolean))].sort(),
        metode_pengadaan: [...new Set(umRealAll.map((r: any) => r.metode_pengadaan).filter(Boolean))].sort(),
        jenis_pengadaan: [...new Set(umRealAll.map((r: any) => r.jenis_pengadaan).filter(Boolean))].sort(),
        satker: Object.values(satkerMap).sort((a, b) => a.n.localeCompare(b.n)),
      },
    });
  }

  // ── Manual RUP (Kualitas Data) ───────────────────────────────

  async listManualRUP(p: Record<string, any>) {
    const periode = String(p.periode ?? "").trim() || null;
    const rows = periode
      ? await this.sql`SELECT * FROM rup_manual WHERE periode = ${periode} ORDER BY kode_rup`
      : await this.sql`SELECT * FROM rup_manual ORDER BY periode DESC, kode_rup`;
    return Api.ok(rows.map((r: any) => ({ ...r, pagu: Number(r.pagu ?? 0) })));
  }

  async addManualRUP(p: Record<string, any>) {
    const periode = String(p.periode ?? "").trim();
    const kode_rup = String(p.kode_rup ?? "").trim();
    const nama_paket = String(p.nama_paket ?? "").trim();
    const nama_satker = String(p.nama_satker ?? "").trim();
    const kode_satker = String(p.kode_satker ?? "").trim();
    const pagu = Number(p.pagu ?? 0);

    if (!periode || !kode_rup || !nama_paket) throw new ApiException("Periode, kode_rup, dan nama_paket wajib diisi.");
    if (pagu <= 0) throw new ApiException("Pagu harus lebih dari 0.");

    const [tahun, bulan] = periode.split("-").map(Number);
    const cara = N.cara(p.cara_pengadaan ?? "Penyedia");
    const metode = String(p.metode_pengadaan ?? "").trim() || "-";
    const jenis = String(p.jenis_pengadaan ?? "").trim() || "-";
    const sumberDana = N.sumberDana(String(p.sumber_dana ?? ""));

    await this.sql`DELETE FROM rup_manual WHERE periode = ${periode} AND kode_rup = ${kode_rup}`;
    await this.sql`
      INSERT INTO rup_manual (periode, bulan, tahun, nama_satker, kode_satker, cara_pengadaan, metode_pengadaan, jenis_pengadaan, nama_paket, kode_rup, sumber_dana, produk_dalam_negeri, pagu)
      VALUES (${periode}, ${bulan}, ${tahun}, ${nama_satker}, ${kode_satker}, ${cara}, ${metode}, ${jenis}, ${nama_paket}, ${kode_rup}, ${sumberDana}, ${"Ya"}, ${pagu})`;

    // Pastikan juga masuk ke rup_records agar run_matching mengenalinya
    const inRup = await this.sql`SELECT id FROM rup_records WHERE periode = ${periode} AND kode_rup = ${kode_rup}`;
    if (inRup.length === 0) {
      await this.sql`
        INSERT INTO rup_records (upload_id, periode, bulan, tahun, kode_satker, nama_satker, cara_pengadaan, metode_pengadaan, jenis_pengadaan, nama_paket, kode_rup, sumber_dana, produk_dalam_negeri, pagu)
        VALUES (${"manual-" + Date.now()}, ${periode}, ${bulan}, ${tahun}, ${kode_satker}, ${nama_satker}, ${cara}, ${metode}, ${jenis}, ${nama_paket}, ${kode_rup}, ${sumberDana}, ${"Ya"}, ${pagu})`;
    }

    await this.matching.run(periode);
    if (tahun && bulan) await this.matching.buildAggregate(periode, bulan, tahun);
    return Api.ok({ periode, kode_rup }, "RUP manual berhasil ditambahkan dan matching diperbarui.");
  }

  async deleteManualRUP(p: Record<string, any>) {
    const periode = String(p.periode ?? "").trim();
    const kode_rup = String(p.kode_rup ?? "").trim();
    if (!kode_rup) throw new ApiException("kode_rup wajib diisi.");
    if (periode) {
      await this.sql`DELETE FROM rup_manual WHERE periode = ${periode} AND kode_rup = ${kode_rup}`;
      await this.sql`DELETE FROM rup_records WHERE periode = ${periode} AND kode_rup = ${kode_rup} AND upload_id LIKE 'manual-%'`;
      await this.matching.run(periode);
      const [tahun, bulan] = periode.split("-").map(Number);
      if (tahun && bulan) await this.matching.buildAggregate(periode, bulan, tahun);
    } else {
      await this.sql`DELETE FROM rup_manual WHERE kode_rup = ${kode_rup}`;
    }
    return Api.ok({ kode_rup }, "RUP manual berhasil dihapus.");
  }

  // ── Pengaturan & Pemisahan Paket Gabungan ─────────────────────

  async getGabunganConfig(_p: Record<string, any>) {
    const cfg = await this.sql`
      SELECT 1 FROM status_overrides
      WHERE kode_rup = '__CONFIG_SEPARATE_GABUNGAN__' AND override_type = '__CONFIG__'
      LIMIT 1`;
    const moved = await this.sql`
      SELECT kode_rup, keterangan, updated_at FROM status_overrides
      WHERE override_type = 'Gabungan'
      ORDER BY updated_at DESC`;
    return Api.ok({
      auto_separate_gabungan: cfg.length > 0,
      manual_moved_count: moved.length,
      manual_moved_items: moved,
    });
  }

  async saveGabunganConfig(p: Record<string, any>) {
    const autoSep = [true, "true", "1", 1].includes(p.auto_separate_gabungan ?? false);
    await this.sql`DELETE FROM status_overrides WHERE kode_rup = '__CONFIG_SEPARATE_GABUNGAN__'`;
    if (autoSep) {
      await this.sql.unsafe(
        `INSERT INTO status_overrides (kode_rup, override_type, keterangan, updated_at)
         VALUES ($1, $2, $3, NOW())`,
        ["__CONFIG_SEPARATE_GABUNGAN__", "__CONFIG__", "Otomatis pisahkan semua paket penggabungan multi-kontrak ke menu Paket Gabungan"]
      );
    }
    return Api.ok(
      { auto_separate_gabungan: autoSep },
      autoSep
        ? "Opsi aktif: semua paket penggabungan dipisahkan ke menu Paket Gabungan."
        : "Opsi nonaktif: paket penggabungan (kecuali yang dipindah manual) ditampilkan kembali di Sandingan RUP."
    );
  }

  async moveToGabungan(p: Record<string, any>) {
    const kode_rup = String(p.kode_rup ?? "").trim();
    if (!kode_rup) throw new ApiException("kode_rup wajib diisi.");
    const keterangan = String(p.keterangan ?? "").trim() || "Dipindahkan ke menu Paket Gabungan untuk memisahkan dari data valid";

    const existing = await this.sql`SELECT id FROM status_overrides WHERE kode_rup = ${kode_rup}`;
    if (existing.length > 0) {
      await this.sql`UPDATE status_overrides SET
        override_type = 'Gabungan', keterangan = ${keterangan}, updated_at = NOW()
        WHERE kode_rup = ${kode_rup}`;
    } else {
      await this.sql.unsafe(
        `INSERT INTO status_overrides (kode_rup, override_type, keterangan, updated_at)
         VALUES ($1, $2, $3, NOW())`,
        [kode_rup, "Gabungan", keterangan]
      );
    }
    return Api.ok({ kode_rup }, `Paket RUP ${kode_rup} berhasil dipindahkan ke menu Paket Gabungan.`);
  }

  async restoreFromGabungan(p: Record<string, any>) {
    const kode_rup = String(p.kode_rup ?? "").trim();
    if (!kode_rup) throw new ApiException("kode_rup wajib diisi.");
    await this.sql`DELETE FROM status_overrides WHERE kode_rup = ${kode_rup} AND override_type = 'Gabungan'`;
    return Api.ok({ kode_rup }, `Paket RUP ${kode_rup} berhasil dikembalikan ke data valid Sandingan RUP.`);
  }
}
