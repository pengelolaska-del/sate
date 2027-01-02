// ─── RekapService ─────────────────────────────────────────────
import { Api } from "../lib/api.ts";
import * as N from "../lib/normalizer.ts";
import { sumberTransaksiMatch, sumberTransaksiGroupLabel } from "../lib/sumber_transaksi.ts";
import { PeriodeService } from "./periode.ts";
import { EfisiensiRowsService } from "./efisiensi_rows.ts";
import { SandinganService } from "./sandingan.ts";

const METODE_NON_TENDER = ["Pengadaan Langsung", "Penunjukan Langsung", "Seleksi", "Dikecualikan"];

export class RekapService {
  private efisiensi: EfisiensiRowsService;
  constructor(private sql: any, private periodes: PeriodeService, private sandingan: SandinganService) {
    this.efisiensi = new EfisiensiRowsService(sql, periodes);
  }

  async laporanRekap(p: Record<string, any>) {
    const periode = p.periode ?? null;
    const tahun = p.tahun ?? null;
    const periodes = await this.efisiensi.resolvePeriodes(periode, tahun);
    const built = await this.sandingan.buildRows(periode, tahun);
    const totalGabunganDipisah = built.rows.filter((r: any) => r.is_gabungan_dipisah).length;
    const rows = built.rows.filter((r: any) => !r.is_gabungan_dipisah);
    const sum = (set: any[], f: string) => set.reduce((s: number, r: any) => s + Number(r[f] ?? 0), 0);
    const desc = (key: string) => (a: any, b: any) => b[key] - a[key];
    const pct = (pg: number, kt: number) => pg > 0 ? Math.round((pg - kt) / pg * 10000) / 100 : 0;

    // ── Basis murni Rencana RUP (sinkron menu Rencana RUP) ───────
    const seenRup: Record<string, boolean> = {};
    const rupRawRows: any[] = [];
    for (const pr of periodes) {
      const rr = await this.sql`
        SELECT kode_rup, cara_pengadaan, jenis_pengadaan, pagu
        FROM rup_records WHERE periode = ${pr} ORDER BY id`;
      for (const r of rr) {
        const kr = String(r.kode_rup ?? "").trim();
        if (periodes.length > 1 && kr !== "") {
          if (seenRup[kr]) continue;
          seenRup[kr] = true;
        }
        rupRawRows.push(r);
      }
    }

    // a) Cara Pengadaan (murni dari Rencana RUP — identik menu RUP)
    const cara: Record<string, any> = {};
    for (const r of rupRawRows) {
      const k = N.cara(r.cara_pengadaan) || "Tidak Diketahui";
      cara[k] ??= { cara_pengadaan: k, jumlah_paket: 0, nilai: 0 };
      cara[k].jumlah_paket++;
      cara[k].nilai += Number(r.pagu ?? 0);
    }
    const rekapCara = Object.values(cara).sort(desc("nilai"));

    // b.0) Jenis Pengadaan murni dari Rencana RUP (identik menu RUP)
    const jenRup: Record<string, any> = {};
    for (const r of rupRawRows) {
      const k = N.jenisRupLabel(r.jenis_pengadaan);
      jenRup[k] ??= { jenis: k, total: 0, total_pagu: 0 };
      jenRup[k].total++;
      jenRup[k].total_pagu += Number(r.pagu ?? 0);
    }
    const rekapJenisRup = Object.values(jenRup).sort(desc("total_pagu"));

    // Tahap mentah
    const tahap: Record<string, string> = {};
    for (const pr of periodes) {
      const rr = await this.sql`SELECT kode_paket, status_paket_asli FROM realisasi_records WHERE periode = ${pr} ORDER BY id`;
      for (const r of rr) {
        if (String(r.kode_paket ?? "").trim() !== "") tahap[String(r.kode_paket).trim()] = r.status_paket_asli ?? "";
      }
    }

    // Helper status & efisiensi yang 100% sama dengan SandinganService.summarize()
    const isSelesai = (r: any) => r.status_realisasi === "Selesai";
    const isBerjalan = (r: any) => ["Sedang Berjalan", "Campuran"].includes(r.status_realisasi);
    const isBatal = (r: any) => ["Dibatalkan", "Tidak Dilaksanakan"].includes(r.status_realisasi);
    const isBelum = (r: any) => !r.ada_realisasi && !["Dibatalkan", "Tidak Dilaksanakan"].includes(r.status_realisasi);
    const isKnownEfi = (r: any) => !r.is_unmatched || Number(r.pagu) > 0;
    const basisPaguEfi = (r: any) => Number(r.pagu_efisiensi ?? r.pagu ?? 0);

    // b) Rincian Anggaran sesuai Jenis Pengadaan (100% sinkron Sandingan RUP)
    const jen: Record<string, any> = {};
    for (const r of rows) {
      const k = (r.jenis_pengadaan_rup ?? null) || "Tidak Terklasifikasi";
      jen[k] ??= {
        jenis_pengadaan: k, jumlah_paket: 0, jumlah_rup: 0, jumlah_unmatched: 0,
        nilai: 0, selesai: 0, sedang_berjalan: 0, belum_berproses: 0, dibatalkan: 0,
        sudah_berproses: 0, jumlah_manual: 0, nilai_manual: 0,
        pagu_selesai: 0, kontrak_selesai: 0, jumlah_selesai_efi: 0,
      };
      jen[k].jumlah_paket++;
      if (r.is_unmatched) jen[k].jumlah_unmatched++;
      else if (!r.is_split_kontrak) jen[k].jumlah_rup++;
      jen[k].nilai += Number(r.pagu ?? 0);

      if (isSelesai(r)) {
        jen[k].selesai++;
        jen[k].sudah_berproses++;
        if (isKnownEfi(r)) {
          jen[k].pagu_selesai += basisPaguEfi(r);
          jen[k].kontrak_selesai += Number(r.nilai_kontrak ?? 0);
          jen[k].jumlah_selesai_efi++;
        }
      } else if (isBerjalan(r)) {
        jen[k].sedang_berjalan++;
        jen[k].sudah_berproses++;
      } else if (isBatal(r)) {
        jen[k].dibatalkan++;
      } else {
        jen[k].belum_berproses++;
      }
      if (r.is_manual_rup) { jen[k].jumlah_manual++; jen[k].nilai_manual += Number(r.pagu ?? 0); }
    }
    const rekapJenis = Object.values(jen).map((r: any) => {
      const efi = r.pagu_selesai - r.kontrak_selesai;
      return {
        ...r,
        progress: r.jumlah_paket > 0 ? Math.round(r.sudah_berproses / r.jumlah_paket * 10000) / 100 : 0,
        efisiensi_selesai: efi,
        persen_efisiensi_selesai: pct(r.pagu_selesai, r.kontrak_selesai),
        ada_data_efisiensi: r.jumlah_selesai_efi > 0,
      };
    }).sort(desc("jumlah_paket"));
    const manual = rows.filter((r: any) => r.is_manual_rup);

    // c) Metode Pemilihan (hanya Penyedia, sinkron Sandingan)
    const met: Record<string, any> = {};
    for (const r of rows) {
      if (N.cara(r.cara_pengadaan) !== "Penyedia") continue;
      const k = (r.metode_pengadaan_rup ?? null) || "Tidak Diketahui";
      met[k] ??= {
        metode_pengadaan: k, total: 0, belum: 0, on_process: 0, selesai: 0, dibatalkan: 0,
        pagu_selesai: 0, kontrak_selesai: 0, jumlah_selesai_efi: 0,
      };
      met[k].total++;
      if (isBelum(r)) met[k].belum++;
      else if (isBatal(r)) met[k].dibatalkan++;
      else if (isSelesai(r)) {
        met[k].selesai++;
        if (isKnownEfi(r)) {
          met[k].pagu_selesai += basisPaguEfi(r);
          met[k].kontrak_selesai += Number(r.nilai_kontrak ?? 0);
          met[k].jumlah_selesai_efi++;
        }
      } else if (isBerjalan(r)) met[k].on_process++;
    }
    const rekapMetode = Object.values(met).map((r: any) => ({
      ...r,
      efisiensi_selesai: r.pagu_selesai - r.kontrak_selesai,
      persen_efisiensi_selesai: pct(r.pagu_selesai, r.kontrak_selesai),
      ada_data_efisiensi: r.jumlah_selesai_efi > 0,
    })).sort(desc("total"));

    // c.1) Sumber Transaksi (sinkron Sandingan RUP, termasuk multi-kanal pada realisasi_list)
    const tr: Record<string, any> = {};
    const addTransaksiRow = (k: string, pr: any, countUnmatched: boolean) => {
      tr[k] ??= {
        sumber_transaksi: k, total: 0, belum: 0, on_process: 0, selesai: 0, dibatalkan: 0,
        nilai_pagu: 0, nilai_kontrak: 0, tidak_match: 0,
        pagu_selesai: 0, kontrak_selesai: 0, jumlah_selesai_efi: 0,
      };
      tr[k].total++; tr[k].nilai_pagu += Number(pr.pagu ?? 0);
      if (countUnmatched && pr.is_unmatched) tr[k].tidak_match++;
      if (isBelum(pr)) tr[k].belum++;
      else if (isBatal(pr)) tr[k].dibatalkan++;
      else {
        tr[k].nilai_kontrak += Number(pr.nilai_kontrak ?? 0);
        if (isSelesai(pr)) {
          tr[k].selesai++;
          if (isKnownEfi(pr)) {
            tr[k].pagu_selesai += basisPaguEfi(pr);
            tr[k].kontrak_selesai += Number(pr.nilai_kontrak ?? 0);
            tr[k].jumlah_selesai_efi++;
          }
        } else if (isBerjalan(pr)) tr[k].on_process++;
      }
    };
    for (const r of rows) {
      if (!r.ada_realisasi) {
        const k = sumberTransaksiGroupLabel(r.metode_pengadaan_rup ?? null) || "Belum Ada Transaksi";
        addTransaksiRow(k, r, true);
        continue;
      }
      const channels = new Set<string>();
      if (Array.isArray(r.realisasi_list) && r.realisasi_list.length > 0) {
        for (const x of r.realisasi_list) {
          const ch = (x.sumber_transaksi ?? "") || "Tidak Diketahui";
          channels.add(sumberTransaksiGroupLabel(ch) ?? ch);
        }
      } else {
        const ch = (r.sumber_transaksi ?? "") || "Tidak Diketahui";
        channels.add(sumberTransaksiGroupLabel(ch) ?? ch);
      }
      for (const k of channels) {
        const pr = (channels.size > 1 || (Array.isArray(r.realisasi_list) && r.realisasi_list.length > 1))
          ? this.sandingan.projectByRealisasiFilters(r, { sumber_transaksi: k })
          : r;
        addTransaksiRow(k, pr, true);
      }
    }
    const rekapTransaksi = Object.values(tr).map((r: any) => ({
      ...r,
      efisiensi_selesai: r.pagu_selesai - r.kontrak_selesai,
      persen_efisiensi_selesai: pct(r.pagu_selesai, r.kontrak_selesai),
      ada_data_efisiensi: r.jumlah_selesai_efi > 0,
    })).sort(desc("total"));

    // d) Paket berjalan non-tender
    const berjalan = rows
      .filter((r: any) => isBerjalan(r) && METODE_NON_TENDER.includes(r.metode_pengadaan_rup))
      .map((r: any) => ({
        opd: r.nama_satker, nama_paket: r.nama_paket_rup, metode_pengadaan: r.metode_pengadaan_rup,
        proses_tahap: (tahap[String(r.kode_paket ?? "").trim()] ?? "") || "—",
      })).sort((a: any, b: any) => String(a.opd ?? "").toLowerCase().localeCompare(String(b.opd ?? "").toLowerCase()));

    // e) Tender selesai
    const tender = rows
      .filter((r: any) => sumberTransaksiMatch(r.sumber_transaksi ?? null, "Tender") && isSelesai(r))
      .map((r: any) => {
        const basisPagu = basisPaguEfi(r);
        return {
          opd: r.nama_satker, nama_paket: r.nama_paket_rup, pagu_rup: basisPagu,
          realisasi: Number(r.nilai_kontrak), efisiensi: basisPagu - Number(r.nilai_kontrak),
          pemenang: (r.nama_penyedia ?? "") || "—",
        };
      }).sort(desc("efisiensi"));

    // Statistik 100% sinkron Sandingan RUP
    const paketRup      = rows.filter((r: any) => !r.is_unmatched && !r.is_split_kontrak);
    const orphanRows    = rows.filter((r: any) => r.is_unmatched);
    const selesaiRows   = rows.filter(isSelesai);
    const berjalanRows  = rows.filter(isBerjalan);
    const belumRows     = rows.filter(isBelum);
    const dibatalkanRows = rows.filter(isBatal);

    const selesaiEfi = selesaiRows.filter(isKnownEfi);
    const paguSel    = selesaiEfi.reduce((s: number, r: any) => s + basisPaguEfi(r), 0);
    const kontrakSel = sum(selesaiEfi, "nilai_kontrak");

    // ── Ringkasan Realisasi Aktual (sinkron Menu Realisasi & Sandingan RUP) ──
    const realStats = {
      selesai_transaksi: 0,
      selesai_nilai: 0,
      berjalan_transaksi: 0,
      berjalan_nilai: 0,
      aktif_transaksi: 0,
      aktif_nilai: 0,
      dipisah_transaksi: 0,
      dipisah_nilai: 0,
      total_transaksi: 0,
      total_nilai_kontrak: 0,
    };
    for (const r of built.rows) {
      if (!r.ada_realisasi) continue;
      if (Array.isArray(r.realisasi_list) && r.realisasi_list.length > 0) {
        for (const x of r.realisasi_list) {
          if (x._isPrimaryRup === false) continue;
          const v = Number(x.nilai_kontrak ?? 0);
          const isSel = x.status_realisasi === "Selesai";
          if (isSel) { realStats.selesai_transaksi++; realStats.selesai_nilai += v; }
          else { realStats.berjalan_transaksi++; realStats.berjalan_nilai += v; }
          if (r.is_gabungan_dipisah) { realStats.dipisah_transaksi++; realStats.dipisah_nilai += v; }
          else { realStats.aktif_transaksi++; realStats.aktif_nilai += v; }
          realStats.total_transaksi++;
          realStats.total_nilai_kontrak += v;
        }
      } else {
        const tx = Math.round(Number(r.jumlah_transaksi ?? 0));
        if (tx <= 0) continue;
        const v = Number(r.nilai_kontrak ?? 0);
        if (r.status_realisasi === "Selesai") { realStats.selesai_transaksi += tx; realStats.selesai_nilai += v; }
        else { realStats.berjalan_transaksi += tx; realStats.berjalan_nilai += v; }
        if (r.is_gabungan_dipisah) { realStats.dipisah_transaksi += tx; realStats.dipisah_nilai += v; }
        else { realStats.aktif_transaksi += tx; realStats.aktif_nilai += v; }
        realStats.total_transaksi += tx;
        realStats.total_nilai_kontrak += v;
      }
    }

    return Api.ok({
      // ── Summary sinkron Sandingan RUP ──────────────────────────
      total_paket_rup: paketRup.length,
      total_paket_semua: paketRup.length + orphanRows.length,
      total_paket_unmatched: orphanRows.length,
      total_nilai: sum(paketRup, "pagu"),           // hanya RUP (konsisten Menu RUP & Sandingan RUP)
      total_nilai_semua: sum(rows, "pagu"),        // termasuk orphan bermodal pagu manual
      jumlah_selesai: selesaiRows.length,
      jumlah_berjalan: berjalanRows.length,
      jumlah_belum: belumRows.length,
      jumlah_dibatalkan: dibatalkanRows.length,
      pagu_selesai: paguSel,
      kontrak_selesai: kontrakSel,
      efisiensi_selesai: paguSel - kontrakSel,
      persen_efisiensi_selesai: pct(paguSel, kontrakSel),
      rekap_realisasi: realStats,
      // ── Tabel-tabel Rekap ─────────────────────────────────────
      total_paket: rows.length,
      total_manual: manual.length, total_nilai_manual: sum(manual, "pagu"),
      rekap_cara: rekapCara, rekap_jenis_rup: rekapJenisRup, rekap_jenis: rekapJenis,
      rekap_metode: rekapMetode, rekap_transaksi: rekapTransaksi,
      paket_berjalan: berjalan, tender_selesai: tender,
      total_gabungan_dipisah: totalGabunganDipisah,
      auto_separate_gabungan: !!built.auto_separate_gabungan,
    });
  }

  async recapJenisPengadaan(p: Record<string, any>) {
    const maxList = Math.max(1, Number(p.max_list ?? 200));
    const allRows = (await this.sandingan.buildRows(p.periode ?? null, p.tahun ?? null)).rows
      .filter((r: any) => !r.is_gabungan_dipisah);

    const satkers = N.satkerList(p.kode_satker ?? null);
    const rows = allRows.filter((r: any) =>
      (satkers.length === 0 || satkers.includes(String(r.kode_satker)))
      && (!p.metode_pengadaan || r.metode_pengadaan_rup === p.metode_pengadaan)
      && (!p.sumber_dana || r.sumber_dana === p.sumber_dana));

    const grup: Record<string, Record<string, any[]>> = {};
    for (const r of rows) {
      const j = (r.jenis_pengadaan_rup ?? null) || "Tidak Terklasifikasi";
      const paket = {
        kode_rup: r.kode_rup, nama_paket: r.nama_paket_rup, nama_satker: r.nama_satker,
        kode_satker: r.kode_satker, metode_pengadaan: r.metode_pengadaan_rup, pagu: Number(r.pagu),
        status_realisasi: r.status_realisasi, nilai_kontrak: Number(r.nilai_kontrak),
      };
      grup[j] ??= {};
      (grup[j][r.ada_realisasi ? "sudah" : "belum"] ??= []).push(paket);
    }

    const jenis = Object.entries(grup).map(([nama, g]) => {
      const sudah = g.sudah ?? [], belum = g.belum ?? [];
      const total = sudah.length + belum.length;
      return {
        jenis_pengadaan: nama, total,
        sudah_berproses: sudah.length, belum_berproses: belum.length,
        persen_progress: total > 0 ? Math.round(sudah.length / total * 10000) / 100 : 0,
        pagu_sudah: sudah.reduce((s: number, r: any) => s + r.pagu, 0),
        pagu_belum: belum.reduce((s: number, r: any) => s + r.pagu, 0),
        paket_sudah: sudah.slice(0, maxList), paket_belum: belum.slice(0, maxList),
      };
    }).sort((a, b) => b.total - a.total);

    const sudahAll = rows.filter((r: any) => r.ada_realisasi).length;
    return Api.ok({
      jenis,
      total_keseluruhan: { total: rows.length, sudah_berproses: sudahAll, belum_berproses: rows.length - sudahAll },
    });
  }
}
