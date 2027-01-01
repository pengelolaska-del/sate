// ─── EfisiensiRowsService ─────────────────────────────────────
import * as N from "../lib/normalizer.ts";
import { prevPeriode } from "../lib/periode_helper.ts";
import { PeriodeService } from "./periode.ts";

export class EfisiensiRowsService {
  constructor(private sql: any, private periodes: PeriodeService) {}

  normalizeStatus(raw: any): string {
    const s = N.str(raw).trim();
    return s === "Belum Berproses" ? "Sedang Berjalan" : s;
  }

  async selesaiSebelumnya(periode: string | null, tahun: string | null = null): Promise<Record<string, any>> {
    const th = periode ? periode.split("-")[0] : (tahun ?? "");
    if (!th) return {};
    const rows = periode
      ? await this.sql`
          SELECT periode, kode_paket, nama_paket, nama_satker, kode_satker, nilai_kontrak, sumber_transaksi, status_paket_asli
          FROM realisasi_records
          WHERE periode LIKE ${th + '-%'} AND periode < ${periode}
            AND status_paket = 'Selesai'
            AND COALESCE(TRIM(kode_paket), '') <> ''
          ORDER BY periode, id`
      : await this.sql`
          SELECT DISTINCT ON (TRIM(kode_paket))
            periode, TRIM(kode_paket) AS kode_paket, status_paket_asli
          FROM realisasi_records
          WHERE periode LIKE ${th + '-%'}
            AND status_paket = 'Selesai'
            AND COALESCE(TRIM(kode_paket), '') <> ''
          ORDER BY TRIM(kode_paket), periode, id`;
    const map: Record<string, any> = {};
    for (const r of rows) {
      map[String(r.kode_paket).trim()] = periode
        ? {
            periode: r.periode, nama_paket: r.nama_paket ?? "", nama_satker: r.nama_satker ?? "",
            kode_satker: r.kode_satker, nilai_kontrak: Number(r.nilai_kontrak),
            sumber_transaksi: r.sumber_transaksi ?? "", status_asli: r.status_paket_asli ?? "",
          }
        : {
            periode: r.periode, status_asli: r.status_paket_asli ?? "",
          };
    }
    return map;
  }

  async resolvePeriodes(periode?: string | null, tahun?: string | null): Promise<string[]> {
    let list: string[];
    if (periode) {
      list = [periode];
    } else if (tahun) {
      list = await this.periodes.availablePeriodes(tahun);
    } else {
      list = await this.periodes.availablePeriodes();
    }
    list.sort();
    return list;
  }

  async build(periode?: string | null, tahun?: string | null, opts: { lite?: boolean; skipEnums?: boolean } = {}): Promise<{ rows: any[]; enums: any }> {
    const lite = !!opts.lite;
    const skipEnums = !!opts.skipEnums;
    const periodes = await this.resolvePeriodes(periode, tahun);
    const excludeRows = await this.sql`SELECT metode FROM efisiensi_exclude_metode`;
    const excludeSet = new Set(excludeRows.map((r: any) => r.metode));
    const prev = await this.selesaiSebelumnya(periode ?? null, tahun ?? null);
    const manualPaguRows = await this.sql`SELECT kode_paket, pagu FROM manual_pagu`;
    const manualPagu: Record<string, number> = {};
    for (const r of manualPaguRows) manualPagu[r.kode_paket] = Number(r.pagu);

    const statusFinal = (kp: string, raw: any): string => {
      const st = this.normalizeStatus(raw);
      return (st !== "Selesai" && st !== "Dibatalkan" && prev[kp]) ? "Selesai" : st;
    };
    const flagDipertahankan = (kp: string, real: any): any => {
      if (lite) return null;
      const st = this.normalizeStatus(real.status_paket ?? "");
      if (!prev[kp] || st === "Selesai" || st === "Dibatalkan") return null;
      return { dari_periode: prev[kp].periode, status_sekarang: (real.status_paket_asli ?? "") || (real.status_paket ?? "") };
    };

    const enumSumberTr: Record<string, boolean> = {};
    const enumMetode: Record<string, boolean> = {};
    const enumStatus: Record<string, boolean> = {};
    const enumSatker: Record<string, { k: string; n: string }> = {};
    const seenGlobal: Record<string, boolean> = {};
    const rows: any[] = [];
    const matchedRaw: any[] = [];

    // Saat mode 1 tahun penuh (!periode), iterasi dari bulan terbaru agar snapshot kontrak & status terbaru yang dipakai
    const iterPeriodes = periode ? periodes : [...periodes].reverse();
    let seenArr: string[] = [];
    for (const pr of iterPeriodes) {
      const matching = lite
        ? (seenArr.length === 0
            ? await this.sql`SELECT kode_rup, kode_paket, kode_satker, nama_satker,
                pagu_rup, nilai_kontrak, status_matching
                FROM matching_results WHERE periode = ${pr} ORDER BY id`
            : await this.sql`SELECT kode_rup, kode_paket, kode_satker, nama_satker,
                pagu_rup, nilai_kontrak, status_matching
                FROM matching_results
                WHERE periode = ${pr}
                  AND COALESCE(TRIM(kode_paket), '') <> ''
                  AND status_matching IN ('MATCHED', 'UNMATCHED')
                  AND NOT (TRIM(kode_paket) = ANY(${seenArr}))
                ORDER BY id`)
        : (seenArr.length === 0
            ? await this.sql`SELECT id, kode_rup, kode_paket, kode_satker, nama_satker,
                nama_paket_rup, nama_paket_realisasi, pagu_rup, nilai_kontrak, status_matching
                FROM matching_results WHERE periode = ${pr} ORDER BY id`
            : await this.sql`SELECT id, kode_rup, kode_paket, kode_satker, nama_satker,
                nama_paket_rup, nama_paket_realisasi, pagu_rup, nilai_kontrak, status_matching
                FROM matching_results
                WHERE periode = ${pr}
                  AND COALESCE(TRIM(kode_paket), '') <> ''
                  AND status_matching IN ('MATCHED', 'UNMATCHED')
                  AND NOT (TRIM(kode_paket) = ANY(${seenArr}))
                ORDER BY id`);
      if (matching.length === 0) continue;

      const realRows = lite
        ? (seenArr.length === 0
            ? await this.sql`SELECT kode_paket, kode_rup, kode_satker, nama_satker, nilai_kontrak, nama_penyedia, metode_pengadaan,
                jenis_pengadaan, sumber_dana, sumber_transaksi, status_paket, status_paket_asli
                FROM realisasi_records WHERE periode = ${pr} ORDER BY id`
            : await this.sql`SELECT kode_paket, kode_rup, kode_satker, nama_satker, nilai_kontrak, nama_penyedia, metode_pengadaan,
                jenis_pengadaan, sumber_dana, sumber_transaksi, status_paket, status_paket_asli
                FROM realisasi_records
                WHERE periode = ${pr}
                  AND TRIM(kode_paket) = ANY(${[...new Set(matching.map((m: any) => String(m.kode_paket ?? "").trim()).filter(Boolean))]})
                ORDER BY id`)
        : (seenArr.length === 0
            ? await this.sql`SELECT kode_paket, kode_rup, kode_satker, nama_satker, nilai_kontrak, nama_paket, nama_penyedia, metode_pengadaan,
                jenis_pengadaan, sumber_dana, sumber_transaksi, status_paket, status_paket_asli
                FROM realisasi_records WHERE periode = ${pr} ORDER BY id`
            : await this.sql`SELECT kode_paket, kode_rup, kode_satker, nama_satker, nilai_kontrak, nama_paket, nama_penyedia, metode_pengadaan,
                jenis_pengadaan, sumber_dana, sumber_transaksi, status_paket, status_paket_asli
                FROM realisasi_records
                WHERE periode = ${pr}
                  AND TRIM(kode_paket) = ANY(${[...new Set(matching.map((m: any) => String(m.kode_paket ?? "").trim()).filter(Boolean))]})
                ORDER BY id`);
      const realPoolByKp: Record<string, { row: any; used: boolean }[]> = {};
      for (const r of realRows) {
        const kp = String(r.kode_paket ?? "").trim();
        if (kp) (realPoolByKp[kp] ??= []).push({ row: r, used: false });
        if (!skipEnums) {
          if (r.sumber_transaksi) enumSumberTr[r.sumber_transaksi] = true;
          if (r.metode_pengadaan) enumMetode[r.metode_pengadaan] = true;
          if (r.status_paket) enumStatus[r.status_paket] = true;
        }
      }

      const consumeReal = (kp: string, kodeRup: any, nilaiKontrak: any): { found: boolean; exhausted: boolean; row: any } => {
        const pool = realPoolByKp[kp];
        if (!pool || pool.length === 0) return { found: false, exhausted: false, row: {} };
        const krStr = String(kodeRup ?? "").trim();
        const nkNum = Math.round(Number(nilaiKontrak ?? 0));
        let pick = pool.find(e => !e.used && String(e.row.kode_rup ?? "").trim() === krStr && Math.round(Number(e.row.nilai_kontrak ?? 0)) === nkNum)
          ?? pool.find(e => !e.used && Math.round(Number(e.row.nilai_kontrak ?? 0)) === nkNum)
          ?? pool.find(e => !e.used);
        if (!pick) return { found: false, exhausted: true, row: {} };
        pick.used = true;
        return { found: true, exhausted: false, row: pick.row };
      };

      const matchingOrdered = [
        ...matching.filter((m: any) => m.status_matching === "MATCHED"),
        ...matching.filter((m: any) => m.status_matching === "UNMATCHED"),
      ];

      const seenThisPeriod: Record<string, boolean> = {};
      for (const r of matchingOrdered) {
        if (!r.kode_paket || !["MATCHED", "UNMATCHED"].includes(r.status_matching)) continue;
        const kp = String(r.kode_paket).trim();
        if (!skipEnums) enumSatker[r.kode_satker] ??= { k: r.kode_satker, n: r.nama_satker };

        if (seenGlobal[kp]) continue;
        const picked = consumeReal(kp, r.kode_rup, r.nilai_kontrak);
        if (picked.exhausted) continue; // cegah baris duplikat di matching_results terhitung ganda
        seenThisPeriod[kp] = true;
        const real = picked.row;
        const metode = String(real.metode_pengadaan ?? "");

        if (r.status_matching === "MATCHED") {
          const stFinal = statusFinal(kp, real.status_paket ?? null);
          const hasManual = (kp in manualPagu) && manualPagu[kp] > 0;
          const useManualSelesai = stFinal === "Selesai" && hasManual;
          matchedRaw.push({
            periode: pr, kode_rup: r.kode_rup, kode_paket: kp,
            kode_satker: r.kode_satker, nama_satker: r.nama_satker,
            nama_paket_rup: lite ? null : r.nama_paket_rup,
            nama_paket_realisasi: lite ? null : r.nama_paket_realisasi,
            nama_penyedia: real.nama_penyedia ?? "", metode_pengadaan: metode,
            jenis_pengadaan: (real.jenis_pengadaan ?? "") || "",
            sumber_dana: (real.sumber_dana ?? "") || "",
            sumber_transaksi: real.sumber_transaksi ?? "",
            pagu_rup: Number(r.pagu_rup),
            manual_pagu: hasManual ? manualPagu[kp] : null,
            use_manual_selesai: useManualSelesai,
            nilai_kontrak: Number(r.nilai_kontrak),
            status_realisasi: stFinal,
            status_dipertahankan: flagDipertahankan(kp, real),
            excluded_dari_efisiensi: excludeSet.has(metode),
            is_manual_pagu: useManualSelesai,
          });
          continue;
        }

        // UNMATCHED
        const hasManual = kp in manualPagu;
        rows.push({
          kode_rup: r.kode_rup || null, kode_paket: kp, periode: pr,
          kode_satker: r.kode_satker, nama_satker: r.nama_satker,
          nama_paket_rup: null,
          nama_paket_realisasi: lite ? "" : ((r.nama_paket_realisasi || (real.nama_paket ?? "")) || ""),
          nama_penyedia: real.nama_penyedia ?? "", metode_pengadaan: metode,
          jenis_pengadaan: real.jenis_pengadaan ?? "", sumber_dana: (real.sumber_dana ?? "") || "",
          sumber_transaksi: real.sumber_transaksi ?? "",
          pagu: hasManual ? manualPagu[kp] : 0,
          nilai_kontrak: Number(r.nilai_kontrak),
          status_realisasi: statusFinal(kp, real.status_paket ?? null),
          status_dipertahankan: flagDipertahankan(kp, real),
          excluded_dari_efisiensi: hasManual ? excludeSet.has(metode) : true,
          is_unmatched: true, is_manual_pagu: hasManual,
          realisasi_list: null,
        });
      }

      // Tangkap transaksi realisasi yang terlewat oleh run_matching akibat tabrakan kode_paket lintas kanal
      for (const [kp, entries] of Object.entries(realPoolByKp)) {
        if (seenGlobal[kp]) continue;
        for (const entry of entries) {
          if (entry.used) continue;
          const real = entry.row;
          const metode = String(real.metode_pengadaan ?? "");
          const hasManual = kp in manualPagu;
          if (!skipEnums && real.kode_satker) enumSatker[real.kode_satker] ??= { k: real.kode_satker, n: real.nama_satker };
          rows.push({
            kode_rup: real.kode_rup || null, kode_paket: kp, periode: pr,
            kode_satker: real.kode_satker, nama_satker: real.nama_satker,
            nama_paket_rup: null,
            nama_paket_realisasi: lite ? "" : (real.nama_paket ?? ""),
            nama_penyedia: real.nama_penyedia ?? "", metode_pengadaan: metode,
            jenis_pengadaan: real.jenis_pengadaan ?? "", sumber_dana: (real.sumber_dana ?? "") || "",
            sumber_transaksi: real.sumber_transaksi ?? "",
            pagu: hasManual ? manualPagu[kp] : 0,
            nilai_kontrak: Number(real.nilai_kontrak ?? 0),
            status_realisasi: statusFinal(kp, real.status_paket ?? null),
            status_dipertahankan: flagDipertahankan(kp, real),
            excluded_dari_efisiensi: hasManual ? excludeSet.has(metode) : true,
            is_unmatched: true, is_manual_pagu: hasManual,
            realisasi_list: null,
          });
          seenThisPeriod[kp] = true;
        }
      }

      for (const kp of Object.keys(seenThisPeriod)) seenGlobal[kp] = true;
      if (!periode && iterPeriodes.length > 1) seenArr = Object.keys(seenGlobal);
    }

    // Group MATCHED by kode_rup
    const groups: Record<string, any[]> = {};
    for (const r of matchedRaw) {
      const key = r.kode_rup || `__NOKEY__${r.kode_paket}`;
      (groups[key] ??= []).push(r);
    }
    for (const group of Object.values(groups)) {
      const g0 = group[0];
      if (group.length === 1) {
        rows.push({
          kode_rup: g0.kode_rup, kode_paket: g0.kode_paket, kode_satker: g0.kode_satker,
          nama_satker: g0.nama_satker, nama_paket_rup: g0.nama_paket_rup,
          nama_paket_realisasi: g0.nama_paket_realisasi, nama_penyedia: g0.nama_penyedia,
          metode_pengadaan: g0.metode_pengadaan, jenis_pengadaan: g0.jenis_pengadaan,
          sumber_dana: g0.sumber_dana ?? "",
          sumber_transaksi: g0.sumber_transaksi,
          pagu: g0.use_manual_selesai ? g0.manual_pagu : g0.pagu_rup,
          nilai_kontrak: g0.nilai_kontrak,
          status_realisasi: g0.status_realisasi, excluded_dari_efisiensi: g0.excluded_dari_efisiensi,
          is_unmatched: false, realisasi_list: null, is_manual_pagu: !!g0.use_manual_selesai,
          periode: g0.periode, status_dipertahankan: g0.status_dipertahankan,
        });
        continue;
      }

      const statuses = group.map(g => g.status_realisasi);
      const allSelesai = statuses.every(s => s === "Selesai");
      const allBerjalan = statuses.every(s => s === "Sedang Berjalan");
      const allUseManual = allSelesai && group.every(g => g.use_manual_selesai);

      rows.push({
        kode_rup: g0.kode_rup,
        kode_paket: group.map(g => g.kode_paket).join(";"),
        kode_satker: g0.kode_satker, nama_satker: g0.nama_satker,
        nama_paket_rup: g0.nama_paket_rup,
        nama_paket_realisasi: lite ? null : [...new Set(group.map(g => g.nama_paket_realisasi).filter(Boolean))].join(" | "),
        nama_penyedia: [...new Set(group.map(g => g.nama_penyedia).filter(Boolean))].join(", "),
        metode_pengadaan: g0.metode_pengadaan, jenis_pengadaan: g0.jenis_pengadaan,
        sumber_dana: g0.sumber_dana ?? "",
        sumber_transaksi: g0.sumber_transaksi,
        pagu: allUseManual ? group.reduce((s, g) => s + Number(g.manual_pagu ?? 0), 0) : g0.pagu_rup,
        nilai_kontrak: group.reduce((s, g) => s + g.nilai_kontrak, 0),
        status_realisasi: allSelesai ? "Selesai" : (allBerjalan ? "Sedang Berjalan" : "Campuran"),
        excluded_dari_efisiensi: group.some(g => g.excluded_dari_efisiensi),
        is_unmatched: false,
        is_manual_pagu: allUseManual,
        periode: g0.periode,
        status_dipertahankan: lite ? null : (group.map(g => g.status_dipertahankan).filter(Boolean)[0] ?? null),
        realisasi_list: lite ? null : group.map(r => ({
          kode_paket: r.kode_paket, nama_penyedia: r.nama_penyedia,
          nilai_kontrak: r.nilai_kontrak, status_realisasi: r.status_realisasi,
          sumber_transaksi: r.sumber_transaksi ?? "", metode_pengadaan: r.metode_pengadaan ?? "",
          jenis_pengadaan: r.jenis_pengadaan ?? "", sumber_dana: r.sumber_dana ?? "",
          nama_paket_realisasi: r.nama_paket_realisasi, periode: r.periode,
          kode_satker: r.kode_satker, nama_satker: r.nama_satker,
        })),
      });
    }

    const sortedSumberTr = Object.keys(enumSumberTr).sort();
    const sortedMetode = Object.keys(enumMetode).sort();
    const sortedStatus = Object.keys(enumStatus).sort();
    const satkerArr = Object.values(enumSatker).sort((a, b) => a.n.toLowerCase().localeCompare(b.n.toLowerCase()));

    return {
      rows,
      enums: {
        sumber_transaksi: sortedSumberTr, metode_pengadaan: sortedMetode,
        status_paket: sortedStatus, satker: satkerArr,
      },
    };
  }

  async notifStatusSelesai(periode: string | null, rows: any[], f: any): Promise<any> {
    const out: any = { periode_lalu: null, dipertahankan: [], hilang: [] };
    if (!periode) return out;

    const seen: Record<string, boolean> = {};
    for (const r of rows) {
      if (!r.status_dipertahankan) continue;
      const key = r.kode_paket ?? r.kode_rup ?? "";
      if (seen[key]) continue;
      seen[key] = true;
      out.dipertahankan.push({
        kode_rup: r.kode_rup, kode_paket: r.kode_paket, nama_satker: r.nama_satker,
        nama_paket: r.nama_paket_rup ?? r.nama_paket_realisasi ?? "",
        nilai_kontrak: r.nilai_kontrak, dari_periode: r.status_dipertahankan.dari_periode,
        status_sekarang: r.status_dipertahankan.status_sekarang,
      });
    }

    const kpNowRows = await this.sql`SELECT kode_paket FROM realisasi_records WHERE periode = ${periode}`;
    const kpNow = new Set(kpNowRows.map((r: any) => String(r.kode_paket).trim()));
    const satkers = N.satkerList(f.kode_satker ?? null);
    const prev = await this.selesaiSebelumnya(periode);
    const { sumberTransaksiMatch } = await import("../lib/sumber_transaksi.ts");
    for (const [kp, info] of Object.entries(prev) as [string, any][]) {
      if (kpNow.has(kp)) continue;
      if (satkers.length > 0 && !satkers.includes(String(info.kode_satker))) continue;
      if (f.sumber_transaksi && !sumberTransaksiMatch(info.sumber_transaksi, f.sumber_transaksi)) continue;
      out.hilang.push({
        kode_paket: kp, nama_satker: info.nama_satker, nama_paket: info.nama_paket,
        nilai_kontrak: info.nilai_kontrak, dari_periode: info.periode,
      });
    }
    out.periode_lalu = out.dipertahankan[0]?.dari_periode ?? out.hilang[0]?.dari_periode ?? prevPeriode(periode);

    return out;
  }
}
