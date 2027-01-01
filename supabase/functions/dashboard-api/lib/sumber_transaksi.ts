// ─── SumberTransaksi filter ───────────────────────────────────

const GABUNGAN: Record<string, string[]> = {
  Tender: ["Tender", "Seleksi"],
};

const ANALISIS_ALIAS: Record<string, string> = {
  "e-katalog 6.0": "E-Katalog Versi 6.0",
  "e-katalog versi 6.0": "E-Katalog Versi 6.0",
  "e katalog 6.0": "E-Katalog Versi 6.0",
  "e katalog versi 6.0": "E-Katalog Versi 6.0",
  "tokodaring": "Toko Daring",
  "toko daring": "Toko Daring",
  "swakelola": "Pencatatan Swakelola",
  "pencatatan swakelola": "Pencatatan Swakelola",
  "pencatatan": "Pencatatan Non Tender",
  "pencatatan non tender": "Pencatatan Non Tender",
};

export function normalizeSumberTransaksiAnalisis(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!s) return "(Tidak Diketahui)";
  const key = s.toLowerCase().replace(/\s+/g, " ");
  return ANALISIS_ALIAS[key] ?? s;
}

export function sumberTransaksiMatch(rowValue: string | null, filter: string | null): boolean {
  if (!filter) return true;
  const group = GABUNGAN[filter];
  if (group) return group.includes(rowValue ?? "");
  return (rowValue ?? "") === filter
    || normalizeSumberTransaksiAnalisis(rowValue) === normalizeSumberTransaksiAnalisis(filter);
}

export function sumberTransaksiRowMatches(row: Record<string, any>, filter: string | null): boolean {
  if (!filter) return true;
  if (row.ada_realisasi) {
    if (sumberTransaksiMatch(row.sumber_transaksi ?? null, filter)) return true;
    if (Array.isArray(row.realisasi_list)) {
      return row.realisasi_list.some((x: any) =>
        x?.sumber_transaksi && sumberTransaksiMatch(x.sumber_transaksi, filter)
      );
    }
    return false;
  }
  const group = GABUNGAN[filter];
  return group != null && group.includes(row.metode_pengadaan_rup ?? "");
}

export function sumberTransaksiGroupLabel(metodeRup: string | null): string | null {
  for (const [label, members] of Object.entries(GABUNGAN)) {
    if (members.includes(metodeRup ?? "")) return label;
  }
  return null;
}
