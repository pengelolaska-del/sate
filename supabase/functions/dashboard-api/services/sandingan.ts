// ─── SandinganService ─────────────────────────────────────────
import { Api } from "../lib/api.ts";
import * as N from "../lib/normalizer.ts";
import { castRow } from "../lib/rows.ts";
import { sumberTransaksiMatch, sumberTransaksiRowMatches, sumberTransaksiGroupLabel } from "../lib/sumber_transaksi.ts";
import { PeriodeService } from "./periode.ts";
import { EfisiensiRowsService } from "./efisiensi_rows.ts";

const STATUS_ORDER: Record<string, number> = { Selesai: 0, "Sedang Berjalan": 1, "Belum Berproses": 2, "Tidak Dilaksanakan": 3, Dibatalkan: 4 };

export class SandinganService {
  private efisiensi: EfisiensiRowsService;
  constructor(private sql: any, private periodes: PeriodeService) {
    this.efisiensi = new EfisiensiRowsService(sql, periodes);
  }

  async list(p: Record<string, any>) {
    const periode = p.periode ?? null;
    const tahun = p.tahun ?? null;
    const page = Math.max(1, Number(p.page ?? 1));
    const perPage = Math.max(1, Math.min(50000, Number(p.per_page ?? 50)));

    const base = await this.buildRows(periode, tahun);
    let rows = base.rows;

    const totalGabunganAllGlobal = rows.filter((r: any) => r.is_realisasi_gabungan || r.is_gabungan_dipisah).length;
    const totalDipisahGlobal = rows.filter((r: any) => r.is_gabungan_dipisah).length;
    const totalGabunganValidGlobal = rows.filter((r: any) => r.is_realisasi_gabungan && !r.is_gabungan_dipisah).length;

    const satkers = N.satkerList(p.kode_satker ?? null);
    if (satkers.length > 0) rows = rows.filter((r: any) => satkers.includes(String(r.kode_satker)));
    for (const [param, field] of [["metode_pengadaan", "metode_pengadaan_rup"], ["jenis_pengadaan", "jenis_pengadaan_rup"], ["sumber_dana", "sumber_dana"]] as const) {
      if (p[param]) rows = rows.filter((r: any) => r[field] === p[param]);
    }
    if (p.sumber_transaksi) {
      rows = rows
        .filter((r: any) => sumberTransaksiRowMatches(r, p.sumber_transaksi))
        .map((r: any) => this.projectBySumberTransaksi(r, p.sumber_transaksi));
    }

    const gabMode = String(p.gabungan_mode ?? ([true, "true", "1", 1].includes(p.hanya_gabungan ?? false) ? "only_gabungan" : "exclude")).trim();
    const totalGabunganAll = rows.filter((r: any) => r.is_realisasi_gabungan || r.is_gabungan_dipisah).length;
    const dipisahRows = rows.filter((r: any) => r.is_gabungan_dipisah);
    const totalDipisah = dipisahRows.length;
    const transaksiDipisah = Math.round(dipisahRows.reduce((s: number, r: any) => s + Number(r.ada_realisasi ? (r.jumlah_transaksi ?? 0) : 0), 0));
    const kontrakDipisah = dipisahRows.reduce((s: number, r: any) => s + Number(r.ada_realisasi ? (r.nilai_kontrak ?? 0) : 0), 0);
    const totalGabunganValid = rows.filter((r: any) => r.is_realisasi_gabungan && !r.is_gabungan_dipisah).length;

    if (gabMode === "only") {
      rows = rows.filter((r: any) => r.is_realisasi_gabungan || r.is_gabungan_dipisah);
      if (p.gab_status_pisah === "dipisah") rows = rows.filter((r: any) => r.is_gabungan_dipisah);
      else if (p.gab_status_pisah === "belum") rows = rows.filter((r: any) => !r.is_gabungan_dipisah);
    } else if (gabMode === "only_gabungan") {
      rows = rows.filter((r: any) => r.is_realisasi_gabungan && !r.is_gabungan_dipisah);
    } else if (gabMode === "exclude") {
      rows = rows.filter((r: any) => !r.is_gabungan_dipisah);
    }

    // Notif before status/search filter
    const notif = await this.efisiensi.notifStatusSelesai(periode, rows, {
      kode_satker: p.kode_satker ?? null, sumber_transaksi: p.sumber_transaksi ?? null,
    });

    if (p.status_paket) {
      rows = rows.filter((r: any) => {
        if (p.status_paket === "Belum Berproses") return !r.ada_realisasi && !["Dibatalkan", "Tidak Dilaksanakan"].includes(r.status_realisasi);
        if (p.status_paket === "Sedang Berjalan") return ["Sedang Berjalan", "Campuran"].includes(r.status_realisasi);
        return r.status_realisasi === p.status_paket;
      });
    }
    if (p.search) {
      const terms = N.keywords(p.search);
      rows = rows.filter((r: any) => N.containsAny(terms, r.nama_paket_rup, r.kode_rup, r.nama_satker, r.nama_penyedia, r.nama_paket_realisasi));
    }

    const totalGabungan = rows.filter((r: any) => r.is_realisasi_gabungan).length;

    this.sortRows(rows, p.sort_by ?? null, (p.sort_dir ?? "desc") === "asc" ? 1 : -1);
    const baseSummary = this.summarize(rows, totalGabungan);
    const summary = {
      ...baseSummary,
      total_dipisah: totalDipisah,
      transaksi_dipisah: transaksiDipisah,
      kontrak_dipisah: kontrakDipisah,
      realisasi_total_transaksi: Number(baseSummary.transaksi_total ?? 0) + transaksiDipisah,
      realisasi_total_kontrak: Number(baseSummary.total_kontrak_semua ?? baseSummary.total_kontrak ?? 0) + kontrakDipisah,
      total_dipisah_global: totalDipisahGlobal,
      total_gabungan_all: totalGabunganAll,
      total_gabungan_all_global: totalGabunganAllGlobal,
      total_gabungan_valid: totalGabunganValid,
      total_gabungan_valid_global: totalGabunganValidGlobal,
    };
    rows = this.collapseGroups(rows);

    const total = rows.length;
    return Api.ok({
      total, page, per_page: perPage, total_pages: Math.max(1, Math.ceil(total / perPage)),
      auto_separate_gabungan: !!base.auto_separate_gabungan,
      summary, notif_status: notif,
      items: rows.slice((page - 1) * perPage, page * perPage),
      enums: { sumber: base.enumSumber, satker: base.enumSatker, sumber_transaksi: base.enumSumberTransaksi },
    });
  }

  async buildRows(periode?: string | null, tahun?: string | null): Promise<any> {
    const efi = await this.efisiensi.build(periode, tahun);

    let periodes: string[];
    if (periode) { periodes = [periode]; }
    else if (tahun) { periodes = await this.efisiensi.resolvePeriodes(null, String(tahun)); }
    else { periodes = (await this.periodes.availablePeriodes()).slice(0, 1); }
    periodes.sort();

    const rup: Record<string, any> = {};
    for (const pr of periodes) {
      const rows = await this.sql`SELECT id, kode_rup, kode_satker, nama_satker, nama_paket,
        metode_pengadaan, jenis_pengadaan, cara_pengadaan, sumber_dana, pagu
        FROM rup_records WHERE periode = ${pr} ORDER BY id`;
      for (const o of rows) {
        const r = castRow({ ...o });
        const kr = String(r.kode_rup ?? "").trim();
        if (kr !== "") rup[kr] = { ...r, _periode: pr };
      }
    }

    const manualPaguRows = await this.sql`SELECT kode_paket FROM manual_pagu`;
    const manualPaguSet = new Set(manualPaguRows.map((r: any) => String(r.kode_paket).trim()));
    const overrideRows = await this.sql`SELECT kode_rup, override_type, keterangan, kode_paket_manual, nama_paket_manual, nama_penyedia_manual, nilai_kontrak_manual, status_manual FROM status_overrides`;
    const autoSeparateGabungan = overrideRows.some((o: any) => o.kode_rup === "__CONFIG_SEPARATE_GABUNGAN__" && o.override_type === "__CONFIG__");
    const overrides: Record<string, any> = {};
    for (const o of overrideRows) {
      if (o.override_type === "__CONFIG__") continue;
      overrides[o.kode_rup] = { ...o };
    }
    const splitRows = await this.sql`SELECT kode_paket, pagu, sumber_pagu FROM kontrak_splits`;
    const splits: Record<string, any> = {};
    for (const o of splitRows) splits[o.kode_paket] = { ...o };
    const aliasRows = await this.sql`SELECT id, kode_rup_lama, kode_rup_baru, created_at FROM kode_rup_aliases ORDER BY id ASC`;
    const aliasesByBaru: Record<string, any[]> = {};
    for (const a of aliasRows) {
      const k = String(a.kode_rup_baru ?? "").trim();
      if (!k) continue;
      (aliasesByBaru[k] ??= []).push({
        id: Number(a.id),
        kode_rup_lama: String(a.kode_rup_lama ?? "").trim(),
        kode_rup_baru: k,
        created_at: a.created_at ?? null,
      });
    }

    return this.compose(efi.rows, rup, efi.enums.sumber_transaksi, manualPaguSet, overrides, splits, aliasesByBaru, autoSeparateGabungan);
  }

  compose(efiRows: any[], rup: Record<string, any>, enumSumberTransaksi: string[], manualPaguSet: Set<string>, overrides: Record<string, any>, splits: Record<string, any>, aliasesByBaru: Record<string, any[]> = {}, autoSeparateGabungan = false): any {
    const claimsByRup: Record<string, any[]> = {};
    const claimedEfiIdx = new Set<number>();
    efiRows.forEach((r: any, efiIdx: number) => {
      const parts = N.splitKodeRup(r.kode_rup ?? null).filter((krPart) => krPart in rup);
      if (parts.length === 0) return;
      claimedEfiIdx.add(efiIdx);
      for (let idx = 0; idx < parts.length; idx++) {
        (claimsByRup[parts[idx]] ??= []).push({ ...r, _isPrimaryRup: idx === 0, _rupGroupSize: parts.length });
      }
    });

    const enumSumber = [...new Set(Object.values(rup).map((r: any) => r.sumber_dana).filter(Boolean))].sort();
    const satkerMap: Record<string, any> = {};
    for (const r of Object.values(rup)) satkerMap[r.kode_satker + "|" + r.nama_satker] = { k: r.kode_satker, n: r.nama_satker };
    const enumSatker = Object.values(satkerMap).sort((a: any, b: any) => cmp(a.n, b.n));

    const rows: any[] = [];
    for (const [kr, rp] of Object.entries(rup)) {
      let match = this.mergeClaims(claimsByRup[kr] ?? [], rp);
      let extra: any[] = [];
      if (match && match.realisasi_list?.length > 0) {
        [match, extra] = this.applySplits(match, rp, kr, splits);
      }
      const ovRaw = overrides[kr] ?? null;
      const isGabMoved = !!ovRaw && ovRaw.override_type === "Gabungan";
      const isSpecialOverride = !!ovRaw && ["Tidak Dilaksanakan", "Catatan"].includes(ovRaw.override_type);
      const ov = (ovRaw && ovRaw.override_type !== "Gabungan" && (!match || isSpecialOverride)) ? ovRaw : null;
      const aliasHist = match ? (aliasesByBaru[kr] ?? null) : null;
      let row = this.makeRow(kr, rp, match, manualPaguSet, aliasHist);
      if (ov) row = this.applyOverride(row, ov);
      row.is_gabungan_manual_moved = isGabMoved;
      row.is_gabungan_dipisah = isGabMoved || (autoSeparateGabungan && !!row.is_realisasi_gabungan);
      row.gabungan_note = isGabMoved ? (ovRaw.keterangan ?? null) : null;
      rows.push(row);
      rows.push(...extra);
    }

    // Orphan (hanya yang benar-benar belum ter-attach ke RUP manapun)
    efiRows.forEach((r: any, efiIdx: number) => {
      if (!r.is_unmatched || claimedEfiIdx.has(efiIdx)) return;
      rows.push({
        kode_rup: "UNMATCHED-" + r.kode_paket, periode: r.periode ?? null,
        kode_satker: r.kode_satker, nama_satker: r.nama_satker,
        nama_paket_rup: null, metode_pengadaan_rup: null,
        jenis_pengadaan_rup: N.jenis(N.str(r.jenis_pengadaan ?? "")),
        cara_pengadaan: null, sumber_dana: null, pagu: Number(r.pagu),
        ada_realisasi: true, kode_paket: r.kode_paket, nama_paket_realisasi: r.nama_paket_realisasi,
        metode_pengadaan: r.metode_pengadaan, jenis_pengadaan: r.jenis_pengadaan,
        nama_penyedia: r.nama_penyedia, sumber_transaksi: r.sumber_transaksi,
        nilai_kontrak: Number(r.nilai_kontrak), status_realisasi: (r.status_realisasi ?? "") || "Sedang Berjalan",
        status_dipertahankan: r.status_dipertahankan ?? null,
        is_gabungan_kode_rup: false, is_realisasi_gabungan: false, is_manual_rup: false,
        is_manual_pagu: !!r.is_manual_pagu, is_manual_status: false,
        is_merged_alias: false, alias_history: null,
        is_gabungan_manual_moved: false, is_gabungan_dipisah: false, gabungan_note: null,
        override_type: null, keterangan_override: null, is_unmatched: true,
        excluded_dari_efisiensi: !!r.excluded_dari_efisiensi,
        realisasi_list: null, jumlah_transaksi: 1,
      });
    });

    return { rows, enumSumber, enumSatker, enumSumberTransaksi, auto_separate_gabungan: autoSeparateGabungan };
  }

  private projectBySumberTransaksi(row: any, filter: string): any {
    if (!filter || !row.ada_realisasi || !Array.isArray(row.realisasi_list) || row.realisasi_list.length === 0) {
      return row;
    }
    const matching = row.realisasi_list.filter((x: any) =>
      x?.sumber_transaksi && sumberTransaksiMatch(x.sumber_transaksi, filter)
    );
    if (matching.length === 0 || matching.length === row.realisasi_list.length) {
      return row;
    }
    const sts = matching.map((x: any) => x.status_realisasi);
    const stFinal = sts.every((s: string) => s === "Selesai")
      ? "Selesai"
      : sts.every((s: string) => s === "Sedang Berjalan")
      ? "Sedang Berjalan"
      : "Campuran";
    return {
      ...row,
      nilai_kontrak: matching.reduce((s: number, x: any) => s + (x._isPrimaryRup !== false ? Number(x.nilai_kontrak ?? 0) : 0), 0),
      jumlah_transaksi: matching.filter((x: any) => x._isPrimaryRup !== false).length,
      status_realisasi: stFinal,
      sumber_transaksi: matching[0].sumber_transaksi ?? row.sumber_transaksi,
      nama_penyedia: [...new Set(matching.map((x: any) => x.nama_penyedia).filter(Boolean))].join(", ") || row.nama_penyedia,
    };
  }

  private mergeClaims(claims: any[], rup: any): any {
    if (claims.length <= 1) return claims[0] ?? null;
    const st = claims.map(c => c.status_realisasi);
    const list: any[] = [];
    for (const c of claims) {
      const isPrim = c._isPrimaryRup !== false;
      if (c.realisasi_list?.length > 0) {
        for (const item of c.realisasi_list) {
          list.push({ ...item, _isPrimaryRup: item._isPrimaryRup !== false && isPrim });
        }
      } else {
        list.push({
          kode_paket: c.kode_paket, nama_penyedia: c.nama_penyedia,
          nilai_kontrak: c.nilai_kontrak, status_realisasi: c.status_realisasi,
          sumber_transaksi: c.sumber_transaksi ?? null, metode_pengadaan: c.metode_pengadaan ?? null,
          periode: c.periode ?? null, kode_satker: c.kode_satker, nama_satker: c.nama_satker,
          _isPrimaryRup: isPrim,
        });
      }
    }
    const c0 = claims[0];
    const allSelesaiManual = st.every(s => s === "Selesai") && claims.every(c => c.is_manual_pagu);
    return {
      kode_paket: claims.map(c => c.kode_paket).join(";"),
      nama_paket_realisasi: c0.nama_paket_realisasi, metode_pengadaan: c0.metode_pengadaan,
      jenis_pengadaan: c0.jenis_pengadaan, sumber_transaksi: c0.sumber_transaksi,
      nama_penyedia: [...new Set(claims.map(c => c.nama_penyedia).filter(Boolean))].join(", "),
      pagu: allSelesaiManual ? claims.reduce((s, c) => s + (c._isPrimaryRup !== false ? Number(c.pagu) : 0), 0) : Number(rup.pagu),
      nilai_kontrak: claims.reduce((s, c) => s + (c._isPrimaryRup !== false ? Number(c.nilai_kontrak) : 0), 0),
      status_realisasi: st.every(s => s === "Selesai") ? "Selesai" : st.every(s => s === "Sedang Berjalan") ? "Sedang Berjalan" : "Campuran",
      excluded_dari_efisiensi: claims.every(c => c.excluded_dari_efisiensi),
      is_manual_pagu: allSelesaiManual,
      realisasi_list: list, periode: c0.periode ?? null,
      status_dipertahankan: claims.map(c => c.status_dipertahankan).filter(Boolean)[0] ?? null,
      _isPrimaryRup: claims.some(c => c._isPrimaryRup !== false),
      _rupGroupSize: Math.max(...claims.map(c => c._rupGroupSize)),
    };
  }

  private applySplits(match: any, rup: any, kr: string, splits: Record<string, any>): [any, any[]] {
    const split: any[] = [], normal: any[] = [];
    for (const x of match.realisasi_list) {
      splits[String(x.kode_paket ?? "").trim()] ? split.push(x) : normal.push(x);
    }
    if (split.length === 0) return [match, []];

    const extra = split.map(x => {
      const sp = splits[String(x.kode_paket).trim()];
      const pagu = Number(sp.pagu);
      return {
        kode_rup: kr, periode: (x.periode ?? null) || (match.periode ?? null),
        kode_satker: (x.kode_satker ?? null) || rup.kode_satker, nama_satker: (x.nama_satker ?? null) || rup.nama_satker,
        nama_paket_rup: rup.nama_paket, metode_pengadaan_rup: rup.metode_pengadaan,
        jenis_pengadaan_rup: N.jenisRupLabel(rup.jenis_pengadaan), cara_pengadaan: rup.cara_pengadaan,
        sumber_dana: rup.sumber_dana, pagu, pagu_efisiensi: pagu,
        ada_realisasi: true, kode_paket: x.kode_paket,
        nama_paket_realisasi: (x.nama_paket_realisasi ?? null) || (match.nama_paket_realisasi ?? ""),
        metode_pengadaan: (x.metode_pengadaan ?? null) || match.metode_pengadaan, jenis_pengadaan: match.jenis_pengadaan,
        nama_penyedia: x.nama_penyedia ?? "", sumber_transaksi: (x.sumber_transaksi ?? null) || match.sumber_transaksi,
        nilai_kontrak: Number(x.nilai_kontrak), status_realisasi: (x.status_realisasi ?? "") || "Sedang Berjalan",
        is_primary_gabungan: false, is_gabungan_kode_rup: false, is_realisasi_gabungan: false,
        is_manual_rup: false, is_manual_pagu: false, is_split_kontrak: true,
        pagu_split_sumber: (sp.sumber_pagu ?? null) || (pagu > 0 ? "LPSE" : "Kosong"),
        is_manual_status: false, override_type: null, keterangan_override: null, is_unmatched: false,
        is_gabungan_manual_moved: false, is_gabungan_dipisah: false, gabungan_note: null,
        realisasi_list: null, excluded_dari_efisiensi: false, jumlah_transaksi: 1,
      };
    });

    if (normal.length === 0) return [null, extra];

    const keep = ["metode_pengadaan", "jenis_pengadaan", "sumber_transaksi", "excluded_dari_efisiensi", "is_manual_pagu"];
    const nw: any = {};
    for (const k of keep) nw[k] = match[k];
    nw.pagu = Number(rup.pagu); nw._isPrimaryRup = true; nw._rupGroupSize = 1;

    if (normal.length === 1) {
      const o = normal[0];
      Object.assign(nw, {
        kode_paket: o.kode_paket, nama_paket_realisasi: (o.nama_paket_realisasi ?? null) || match.nama_paket_realisasi,
        nama_penyedia: o.nama_penyedia, nilai_kontrak: Number(o.nilai_kontrak),
        sumber_transaksi: (o.sumber_transaksi ?? null) || match.sumber_transaksi,
        metode_pengadaan: (o.metode_pengadaan ?? null) || match.metode_pengadaan,
        status_realisasi: o.status_realisasi, realisasi_list: null,
        periode: (o.periode ?? null) || (match.periode ?? null),
      });
    } else {
      const st = normal.map(x => x.status_realisasi);
      Object.assign(nw, {
        kode_paket: normal.map(x => x.kode_paket).join(";"),
        nama_paket_realisasi: match.nama_paket_realisasi,
        nama_penyedia: [...new Set(normal.map(x => x.nama_penyedia).filter(Boolean))].join(", "),
        nilai_kontrak: normal.reduce((s, x) => s + Number(x.nilai_kontrak), 0),
        status_realisasi: st.every(s => s === "Selesai") ? "Selesai" : st.every(s => s === "Sedang Berjalan") ? "Sedang Berjalan" : "Campuran",
        realisasi_list: normal, periode: match.periode ?? null,
      });
    }
    return [nw, extra];
  }

  private makeRow(kr: string, rup: any, m: any, manualPaguSet: Set<string>, aliasHist: any[] | null = null): any {
    const primary = m && !!m._isPrimaryRup;
    const size = m?._rupGroupSize ?? 1;
    const hasAlias = !!(m && aliasHist && aliasHist.length > 0);
    return {
      kode_rup: kr, periode: m?.periode ?? null,
      kode_satker: rup.kode_satker, nama_satker: rup.nama_satker,
      nama_paket_rup: rup.nama_paket, metode_pengadaan_rup: rup.metode_pengadaan,
      jenis_pengadaan_rup: N.jenisRupLabel(rup.jenis_pengadaan),
      cara_pengadaan: rup.cara_pengadaan, sumber_dana: rup.sumber_dana,
      pagu: Number(rup.pagu), ada_realisasi: m != null,
      kode_paket: m ? (m.kode_paket || "") : null,
      nama_paket_realisasi: m ? ((m.nama_paket_realisasi ?? "") || "") : null,
      metode_pengadaan: m ? ((m.metode_pengadaan ?? "") || "") : null,
      jenis_pengadaan: m ? ((m.jenis_pengadaan ?? "") || "") : null,
      nama_penyedia: m ? ((m.nama_penyedia ?? "") || "") : null,
      sumber_transaksi: m ? ((m.sumber_transaksi ?? "") || "") : null,
      nilai_kontrak: m ? (primary ? Number(m.nilai_kontrak) : 0) : 0,
      pagu_efisiensi: (m && !m.is_unmatched && Number(m.pagu ?? 0) > 0) ? Number(m.pagu) : Number(rup.pagu),
      is_primary_gabungan: primary && size > 1,
      status_realisasi: m ? ((m.status_realisasi ?? "") || "Sedang Berjalan") : null,
      status_dipertahankan: m?.status_dipertahankan ?? null,
      is_gabungan_kode_rup: m != null && size > 1,
      is_realisasi_gabungan: m != null && (m.realisasi_list?.length ?? 0) > 1,
      is_manual_rup: false,
      is_manual_pagu: m ? (!m.is_unmatched && !!m.is_manual_pagu) : false,
      is_manual_status: false,
      is_tidak_dilaksanakan: false,
      is_merged_alias: hasAlias,
      alias_history: hasAlias ? aliasHist : null,
      is_gabungan_manual_moved: false,
      is_gabungan_dipisah: false,
      gabungan_note: null,
      override_type: null, keterangan_override: null, is_unmatched: false,
      realisasi_list: m?.realisasi_list ?? null,
      excluded_dari_efisiensi: m ? !!m.excluded_dari_efisiensi : false,
      jumlah_transaksi: !m ? 0 : (Array.isArray(m.realisasi_list)
        ? m.realisasi_list.filter((x: any) => x._isPrimaryRup !== false).length
        : (primary ? 1 : 0)),
    };
  }

  private applyOverride(row: any, ov: any): any {
    row.is_manual_status = true;
    row.override_type = String(ov.override_type);
    row.keterangan_override = String(ov.keterangan ?? "");
    if (ov.override_type === "Dibatalkan") {
      row.status_realisasi = "Dibatalkan";
    } else if (ov.override_type === "Tidak Dilaksanakan") {
      row.status_realisasi = "Tidak Dilaksanakan";
      row.is_tidak_dilaksanakan = true;
    } else if (ov.override_type === "Manual") {
      const kp = String(ov.kode_paket_manual ?? "");
      row.ada_realisasi = true;
      row.kode_paket = kp !== "" ? kp : row.kode_paket;
      row.nama_paket_realisasi = (ov.nama_paket_manual ?? "") !== "" ? ov.nama_paket_manual : row.nama_paket_realisasi;
      row.nama_penyedia = String(ov.nama_penyedia_manual ?? "");
      row.nilai_kontrak = Number(ov.nilai_kontrak_manual ?? 0);
      row.status_realisasi = (ov.status_manual ?? "") || "Selesai";
      row.sumber_transaksi = kp !== "" ? "Realisasi (Disandingkan Manual)" : "Manual";
      row.jumlah_transaksi = kp !== "" ? 1 : 0;
    }
    return row;
  }

  private sortRows(rows: any[], sortBy: string | null, dir: number): void {
    if (!sortBy) {
      rows.sort((a, b) => (statusRank(a.status_realisasi) - statusRank(b.status_realisasi)) || cmp(a.nama_satker, b.nama_satker));
      return;
    }
    const paguKnown = (r: any) => !r.is_unmatched || Number(r.pagu) > 0;
    const val = (r: any): any => {
      switch (sortBy) {
        case "satker": return String(r.nama_satker ?? "").toLowerCase();
        case "paket": return String((r.nama_paket_rup ?? null) || (r.nama_paket_realisasi ?? "")).toLowerCase();
        case "kode_rup": return String(r.kode_rup ?? "").toLowerCase();
        case "metode": return String((r.metode_pengadaan_rup ?? null) || (r.metode_pengadaan ?? "")).toLowerCase();
        case "jenis": return String((r.jenis_pengadaan_rup ?? null) || (r.jenis_pengadaan ?? "")).toLowerCase();
        case "pagu": return Number(r.pagu);
        case "status": return statusRank(r.status_realisasi);
        case "penyedia": return String(r.nama_penyedia ?? "").toLowerCase();
        case "kontrak": return Number(r.nilai_kontrak);
        case "efisiensi": return (r.ada_realisasi && r.status_realisasi === "Selesai" && paguKnown(r)) ? Number(r.pagu_efisiensi ?? r.pagu) - Number(r.nilai_kontrak) : null;
        default: return 0;
      }
    };
    rows.sort((a, b) => {
      const va = val(a), vb = val(b);
      if (va === null && vb === null) return cmp(a.nama_satker, b.nama_satker);
      if (va === null) return 1;
      if (vb === null) return -1;
      if (typeof va === "string") return va.localeCompare(vb as string) * dir;
      return ((va as number) - (vb as number)) * dir || cmp(a.nama_satker, b.nama_satker);
    });
  }

  private summarize(rows: any[], totalGabungan: number): any {
    const sum = (set: any[], f: string) => set.reduce((s, r) => s + Number(r[f]), 0);
    const pct = (pagu: number, kontrak: number) => pagu > 0 ? Math.round((pagu - kontrak) / pagu * 10000) / 100 : 0;

    const matched = rows.filter(r => r.ada_realisasi);
    const selesai = rows.filter(r => r.status_realisasi === "Selesai");
    const berjalan = rows.filter(r => ["Sedang Berjalan", "Campuran"].includes(r.status_realisasi));
    const known = (r: any) => !r.is_unmatched || Number(r.pagu) > 0;
    const selesaiEfi = selesai.filter(known), berjalanEfi = berjalan.filter(known);

    const sumEfi = (set: any[]) => set.reduce((s, r) => s + Number(r.pagu_efisiensi ?? r.pagu ?? 0), 0);
    const paguSel = sumEfi(selesaiEfi), kontrakSel = sum(selesaiEfi, "nilai_kontrak");
    const paguJln = sumEfi(berjalanEfi), kontrakJln = sum(berjalanEfi, "nilai_kontrak");

    const orphan = rows.filter(r => r.is_unmatched);
    const splitByRup: Record<string, any[]> = {};
    for (const r of rows) if (r.is_split_kontrak) (splitByRup[r.kode_rup] ??= []).push(r);
    const paketRup = rows.filter(r => !r.is_unmatched && !r.is_split_kontrak);

    const cnt: Record<string, number> = { Selesai: 0, "Sedang Berjalan": 0, Dibatalkan: 0, "Tidak Dilaksanakan": 0, Belum: 0 };
    for (const r of paketRup) {
      let s: string;
      if (r.status_realisasi === "Tidak Dilaksanakan") { s = "Tidak Dilaksanakan"; }
      else if (r.status_realisasi === "Dibatalkan") { s = "Dibatalkan"; }
      else if (r.ada_realisasi) { s = r.status_realisasi === "Campuran" ? "Sedang Berjalan" : r.status_realisasi; }
      else if (splitByRup[r.kode_rup]) {
        const ss = splitByRup[r.kode_rup].map((x: any) => x.status_realisasi);
        s = ss.every((x: string) => x === "Selesai") ? "Selesai" : "Sedang Berjalan";
      } else { s = "Belum"; }
      cnt[s] = (cnt[s] ?? 0) + 1;
    }
    const orphanSelesai = orphan.filter(r => r.status_realisasi === "Selesai").length;
    const orphanJalan = orphan.length - orphanSelesai;

    return {
      total_gabungan: totalGabungan,
      total_paket_rup: paketRup.length, total_paket_semua: paketRup.length + orphan.length,
      selesai: cnt.Selesai + orphanSelesai, sedang_berjalan: cnt["Sedang Berjalan"] + orphanJalan,
      belum_berproses: cnt.Belum, dibatalkan: cnt.Dibatalkan,
      tidak_dilaksanakan: cnt["Tidak Dilaksanakan"],
      selesai_belum_match: orphanSelesai, berjalan_belum_match: orphanJalan, jumlah_unmatched: orphan.length,
      total_pagu: sum(paketRup, "pagu"),
      total_kontrak: sum(matched.filter(r => !r.is_unmatched), "nilai_kontrak"),
      total_kontrak_semua: sum(matched, "nilai_kontrak"),
      pagu_selesai: paguSel, kontrak_selesai: kontrakSel,
      total_efisiensi_selesai: paguSel - kontrakSel, persen_efisiensi_selesai: pct(paguSel, kontrakSel),
      pagu_berjalan: paguJln, kontrak_berjalan: kontrakJln,
      total_efisiensi_berjalan: paguJln - kontrakJln, persen_efisiensi_berjalan: pct(paguJln, kontrakJln),
      transaksi_selesai: Math.round(sum(selesai, "jumlah_transaksi")),
      transaksi_berjalan: Math.round(sum(berjalan, "jumlah_transaksi")),
      transaksi_total: Math.round(sum(matched, "jumlah_transaksi")),
    };
  }

  private collapseGroups(rows: any[]): any[] {
    const byPaket: Record<string, number[]> = {};
    rows.forEach((r, i) => { if (r.is_gabungan_kode_rup && r.kode_paket) (byPaket[r.kode_paket] ??= []).push(i); });
    for (const idxs of Object.values(byPaket)) {
      let primary: number | null = null;
      for (const i of idxs) if (rows[i].is_primary_gabungan) { primary = i; break; }
      if (primary === null) continue;
      rows[primary].group_members = idxs.filter(i => i !== primary).map(i => ({
        kode_rup: rows[i].kode_rup, nama_paket_rup: rows[i].nama_paket_rup,
        metode_pengadaan_rup: rows[i].metode_pengadaan_rup, jenis_pengadaan_rup: rows[i].jenis_pengadaan_rup,
        pagu: rows[i].pagu, is_manual_pagu: rows[i].is_manual_pagu,
      }));
    }
    return rows.filter(r => !(r.is_gabungan_kode_rup && !r.is_primary_gabungan));
  }
}

function cmp(a: any, b: any): number {
  return String(a ?? "").toLowerCase().localeCompare(String(b ?? "").toLowerCase());
}
function statusRank(status: any): number {
  return STATUS_ORDER[status] ?? 2;
}
