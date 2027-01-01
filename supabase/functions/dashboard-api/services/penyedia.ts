// ─── PenyediaService (Admin: Daftar Penyedia dari Realisasi + Kategori Solo / Luar Solo) ───
import { Api, ApiException } from "../lib/api.ts";
import * as N from "../lib/normalizer.ts";
import { PENYEDIA_SEED, PENYEDIA_SEED_KEY } from "../lib/penyedia_seed.ts";
import { PeriodeService } from "./periode.ts";

const VALID_KATEGORI = new Set(["Solo", "Luar Solo", "Belum Diklasifikasi"]);

const PLACEHOLDER_ADDR = new Set([
  "", "-", "solo", "sool", "a", "aa", "aaa", "aaaa", "aaaaa", "aaaaaa", "aaaaaaa",
  "sss", "ss", "s", "x", "xx", "xxx", "tidak ditemukan", "tidak ada", "belum ada",
  "luar solo", "luar daerah solo",
]);

export function normalizePenyediaKey(nama: string): string {
  return String(nama ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

export function loosePenyediaKey(nama: string): string {
  return String(nama ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function cleanAlamatCsv(raw: string): string | null {
  const s = String(raw ?? "").replace(/\s+/g, " ").trim();
  const low = s.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
  if (!s || PLACEHOLDER_ADDR.has(low) || s.length <= 2) return null;
  return s;
}

function cleanPhoneCsv(raw: string): string | null {
  let s = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!s || /^[-,.\s]+$/.test(s)) return null;
  s = s.replace(/^[,\-\s]+|[,\-\s]+$/g, "").trim();
  if (!s || s === "-" || s === "0") return null;
  if (/^8\d{7,12}$/.test(s)) s = "0" + s;
  return s;
}

function cleanNpwpCsv(raw: string): string | null {
  const s = String(raw ?? "").trim();
  if (!s || /^[-,.\s]+$/.test(s) || s === "0") return null;
  return s;
}

function cleanEmailCsv(raw: string): string | null {
  const s = String(raw ?? "").trim();
  if (!s || !s.includes("@")) return null;
  return s;
}

export function detectKategoriSoloFromLocation(kotaRaw: string, alamatRaw: string): "Solo" | "Luar Solo" | null {
  const kota = String(kotaRaw ?? "").trim().toLowerCase();
  const alamat = String(alamatRaw ?? "").trim().toLowerCase();
  const txt = `${kota} ${alamat}`.trim();
  if (!txt) return null;

  // "Solo Baru" berada di Kab. Sukoharjo (Luar Solo), cek sebelum mencocokkan "solo"
  if (/\bsolo\s*baru\b/.test(txt) || /\bsukoharjo\b|\bkaranganyar\b|\bboyolali\b|\bsragen\b|\bklaten\b|\bwonogiri\b/.test(kota)) {
    return "Luar Solo";
  }
  if (/\bsurakarta\b/.test(txt) || /\bkota\s+solo\b/.test(txt) || kota === "solo") {
    return "Solo";
  }
  if (kota !== "" && !/\bsurakarta\b|\bsolo\b/.test(kota)) {
    return "Luar Solo";
  }
  return null;
}

export class PenyediaService {
  private schemaReady = false;

  constructor(private sql: any, private periodes: PeriodeService) {}

  async ensureSchema(): Promise<void> {
    if (this.schemaReady) return;
    await this.sql.unsafe(`
      CREATE TABLE IF NOT EXISTS penyedia_profiles (
        penyedia_key TEXT PRIMARY KEY,
        nama_penyedia TEXT NOT NULL,
        kategori TEXT NOT NULL DEFAULT 'Belum Diklasifikasi',
        kota_kabupaten TEXT,
        alamat TEXT,
        no_telepon TEXT,
        npwp TEXT,
        email TEXT,
        catatan TEXT,
        sumber_info TEXT NOT NULL DEFAULT 'manual',
        updated_by TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE public.penyedia_profiles
        ADD COLUMN IF NOT EXISTS no_telepon TEXT,
        ADD COLUMN IF NOT EXISTS email TEXT;
      CREATE INDEX IF NOT EXISTS idx_penyedia_profiles_kategori ON penyedia_profiles (kategori);
      ALTER TABLE public.penyedia_profiles ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON TABLE public.penyedia_profiles FROM anon, authenticated;
      CREATE TABLE IF NOT EXISTS cache_state (
        state_key TEXT PRIMARY KEY,
        data_version BIGINT NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const seeded = await this.sql`
      SELECT 1 FROM cache_state WHERE state_key = ${PENYEDIA_SEED_KEY} LIMIT 1`;
    if (seeded.length === 0 && PENYEDIA_SEED.length > 0) {
      const CHUNK = 450;
      for (let i = 0; i < PENYEDIA_SEED.length; i += CHUNK) {
        const sl = PENYEDIA_SEED.slice(i, i + CHUNK);
        const keys = sl.map((r) => r.k);
        const names = sl.map((r) => r.n);
        const kats = sl.map((r) => r.g);
        const kotas = sl.map((r) => r.c ?? null);
        const alamats = sl.map((r) => r.a ?? null);
        const telps = sl.map((r) => r.t ?? null);
        const npwps = sl.map((r) => r.p ?? null);
        const emails = sl.map((r) => r.e ?? null);
        const notes = sl.map((r) => r.m ?? null);
        await this.sql`
          INSERT INTO penyedia_profiles
            (penyedia_key, nama_penyedia, kategori, kota_kabupaten, alamat, no_telepon, npwp, email, catatan, sumber_info, updated_by, updated_at)
          SELECT
            t.k, t.n, t.g, t.c, t.a, t.t, t.p, t.e, t.m, 'seed_csv', 'System Seed', NOW()
          FROM UNNEST(
            ${keys}::text[],
            ${names}::text[],
            ${kats}::text[],
            ${kotas}::text[],
            ${alamats}::text[],
            ${telps}::text[],
            ${npwps}::text[],
            ${emails}::text[],
            ${notes}::text[]
          ) AS t(k, n, g, c, a, t, p, e, m)
          ON CONFLICT (penyedia_key) DO UPDATE SET
            kategori = CASE
              WHEN penyedia_profiles.kategori = 'Belum Diklasifikasi' AND EXCLUDED.kategori <> 'Belum Diklasifikasi'
              THEN EXCLUDED.kategori ELSE penyedia_profiles.kategori
            END,
            kota_kabupaten = COALESCE(penyedia_profiles.kota_kabupaten, EXCLUDED.kota_kabupaten),
            alamat = COALESCE(penyedia_profiles.alamat, EXCLUDED.alamat),
            no_telepon = COALESCE(penyedia_profiles.no_telepon, EXCLUDED.no_telepon),
            npwp = COALESCE(penyedia_profiles.npwp, EXCLUDED.npwp),
            email = COALESCE(penyedia_profiles.email, EXCLUDED.email),
            catatan = COALESCE(penyedia_profiles.catatan, EXCLUDED.catatan),
            updated_at = NOW()`;
      }
      await this.sql`
        INSERT INTO cache_state (state_key, data_version, updated_at)
        VALUES (${PENYEDIA_SEED_KEY}, 1, NOW())
        ON CONFLICT (state_key) DO UPDATE SET
          data_version = cache_state.data_version + 1,
          updated_at = NOW()`;
    }

    this.schemaReady = true;
  }

  private async resolvePeriodes(p: Record<string, any>): Promise<string[]> {
    if (p.periode) return [String(p.periode)];
    if (p.tahun) return this.periodes.availablePeriodes(String(p.tahun));
    return (await this.periodes.availablePeriodes()).slice(0, 1);
  }

  async list(p: Record<string, any>) {
    await this.ensureSchema();
    const periodes = await this.resolvePeriodes(p);
    const page = Math.max(1, Number(p.page ?? 1));
    const perPage = Math.max(1, Math.min(50000, Number(p.per_page ?? 50)));
    const kategoriFilter = String(p.kategori ?? "").trim();
    const sumberTransaksi = String(p.sumber_transaksi ?? "").trim();
    const metodePengadaan = String(p.metode_pengadaan ?? "").trim();
    const satkers = N.satkerList(p.kode_satker ?? null);
    const search = String(p.search ?? "").trim();
    const sortBy = String(p.sort_by ?? "nilai").trim();
    const sortDir = String(p.sort_dir ?? "desc").trim() === "asc" ? 1 : -1;

    if (periodes.length === 0) {
      return Api.ok({
        total: 0, page: 1, per_page: perPage, total_pages: 1,
        summary: {
          total_penyedia: 0, total_transaksi: 0, total_nilai: 0,
          solo_penyedia: 0, solo_transaksi: 0, solo_nilai: 0,
          luar_penyedia: 0, luar_transaksi: 0, luar_nilai: 0,
          belum_penyedia: 0, belum_transaksi: 0, belum_nilai: 0,
        },
        items: [],
        enums: { sumber_transaksi: [], metode_pengadaan: [], satker: [] },
      });
    }

    // Ambil seluruh transaksi realisasi bernilai nama_penyedia valid pada periode/tahun aktif
    // (jika multi-bulan/1 tahun, ambil snapshot terakhir per kode_paket seperti Efisiensi/Rekap agar tidak ganda)
    const rawRows = await this.sql`
      SELECT periode, kode_paket, kode_satker, nama_satker,
             TRIM(nama_penyedia) AS nama_penyedia,
             sumber_transaksi, metode_pengadaan, status_paket, nilai_kontrak
      FROM realisasi_records
      WHERE periode = ANY(${periodes})
        AND COALESCE(TRIM(nama_penyedia), '') <> ''
        AND TRIM(nama_penyedia) <> '-'
      ORDER BY periode DESC, id ASC`;

    // Deduplikasi kode_paket jika multi periode
    const dedupRows: any[] = [];
    if (periodes.length > 1) {
      const seenKp = new Set<string>();
      for (const r of rawRows) {
        const kp = String(r.kode_paket ?? "").trim();
        const tr = String(r.sumber_transaksi ?? "").trim();
        const uniq = kp ? `${kp}|${tr}|${Math.round(Number(r.nilai_kontrak ?? 0))}` : "";
        if (uniq && seenKp.has(uniq)) continue;
        if (uniq) seenKp.add(uniq);
        dedupRows.push(r);
      }
    } else {
      dedupRows.push(...rawRows);
    }

    // Enum dari data periode terpilih sebelum filter dropdown
    const enumTrSet = new Set<string>();
    const enumMtSet = new Set<string>();
    const satkerMap: Record<string, { k: string; n: string }> = {};
    for (const r of dedupRows) {
      if (r.sumber_transaksi) enumTrSet.add(String(r.sumber_transaksi));
      if (r.metode_pengadaan) enumMtSet.add(String(r.metode_pengadaan));
      if (r.kode_satker) satkerMap[String(r.kode_satker)] ??= { k: String(r.kode_satker), n: String(r.nama_satker ?? "") };
    }

    // Load klasifikasi tersimpan
    const profileRows = await this.sql`
      SELECT penyedia_key, nama_penyedia, kategori, kota_kabupaten, alamat, no_telepon, npwp, email, catatan, sumber_info, updated_by, updated_at
      FROM penyedia_profiles`;
    const profileByKey: Record<string, any> = {};
    const profileByLoose: Record<string, any> = {};
    for (const pr of profileRows) {
      const pk = String(pr.penyedia_key);
      profileByKey[pk] = pr;
      const lk = loosePenyediaKey(pk);
      if (lk && (!profileByLoose[lk] || (profileByLoose[lk].kategori === "Belum Diklasifikasi" && pr.kategori !== "Belum Diklasifikasi"))) {
        profileByLoose[lk] = pr;
      }
    }

    // Filter baris realisasi berdasarkan filter satker / sumber transaksi / metode
    const filteredReal = dedupRows.filter((r: any) => {
      if (satkers.length > 0 && !satkers.includes(String(r.kode_satker))) return false;
      if (sumberTransaksi && String(r.sumber_transaksi ?? "") !== sumberTransaksi) return false;
      if (metodePengadaan && String(r.metode_pengadaan ?? "") !== metodePengadaan) return false;
      return true;
    });

    // Agregasi per penyedia
    const aggMap: Record<string, any> = {};
    for (const r of filteredReal) {
      const nama = String(r.nama_penyedia ?? "").trim();
      const key = normalizePenyediaKey(nama);
      if (!key) continue;

      if (!aggMap[key]) {
        const prof = profileByKey[key] ?? profileByLoose[loosePenyediaKey(key)] ?? null;
        aggMap[key] = {
          penyedia_key: key,
          nama_penyedia: nama || prof?.nama_penyedia,
          kategori: VALID_KATEGORI.has(String(prof?.kategori)) ? String(prof.kategori) : "Belum Diklasifikasi",
          kota_kabupaten: prof?.kota_kabupaten ?? null,
          alamat: prof?.alamat ?? null,
          no_telepon: prof?.no_telepon ?? null,
          npwp: prof?.npwp ?? null,
          email: prof?.email ?? null,
          catatan: prof?.catatan ?? null,
          sumber_info: prof?.sumber_info ?? null,
          updated_by: prof?.updated_by ?? null,
          updated_at: prof?.updated_at ?? null,
          jumlah_transaksi: 0,
          selesai: 0,
          sedang_berjalan: 0,
          total_nilai: 0,
          nilai_selesai: 0,
          _satkers: new Set<string>(),
          _transaksiSet: new Set<string>(),
          _metodeSet: new Set<string>(),
        };
      }
      const item = aggMap[key];
      const val = Number(r.nilai_kontrak ?? 0);
      item.jumlah_transaksi++;
      item.total_nilai += val;
      if (String(r.status_paket) === "Selesai") {
        item.selesai++;
        item.nilai_selesai += val;
      } else {
        item.sedang_berjalan++;
      }
      if (r.nama_satker) item._satkers.add(String(r.nama_satker));
      if (r.sumber_transaksi) item._transaksiSet.add(String(r.sumber_transaksi));
      if (r.metode_pengadaan) item._metodeSet.add(String(r.metode_pengadaan));
    }

    let list = Object.values(aggMap).map((it: any) => ({
      penyedia_key: it.penyedia_key,
      nama_penyedia: it.nama_penyedia,
      kategori: it.kategori,
      kota_kabupaten: it.kota_kabupaten,
      alamat: it.alamat,
      no_telepon: it.no_telepon,
      npwp: it.npwp,
      email: it.email,
      catatan: it.catatan,
      sumber_info: it.sumber_info,
      updated_by: it.updated_by,
      updated_at: it.updated_at,
      jumlah_transaksi: it.jumlah_transaksi,
      selesai: it.selesai,
      sedang_berjalan: it.sedang_berjalan,
      total_nilai: it.total_nilai,
      nilai_selesai: it.nilai_selesai,
      jumlah_opd: it._satkers.size,
      opd_sample: [...it._satkers].slice(0, 3),
      sumber_transaksi_list: [...it._transaksiSet].sort(),
      metode_list: [...it._metodeSet].sort(),
    }));

    if (search) {
      const terms = N.keywords(search);
      list = list.filter((it: any) =>
        N.containsAny(terms, it.nama_penyedia, it.kota_kabupaten, it.alamat, it.no_telepon, it.npwp, it.email, it.catatan)
      );
    }

    // Hitung summary sebelum filter kategori agar kartu KPI tetap lengkap & perbandingan Solo vs Luar Solo akurat
    const summary = {
      total_penyedia: list.length,
      total_transaksi: 0,
      total_nilai: 0,
      solo_penyedia: 0,
      solo_transaksi: 0,
      solo_nilai: 0,
      luar_penyedia: 0,
      luar_transaksi: 0,
      luar_nilai: 0,
      belum_penyedia: 0,
      belum_transaksi: 0,
      belum_nilai: 0,
    };
    for (const it of list) {
      summary.total_transaksi += it.jumlah_transaksi;
      summary.total_nilai += it.total_nilai;
      if (it.kategori === "Solo") {
        summary.solo_penyedia++;
        summary.solo_transaksi += it.jumlah_transaksi;
        summary.solo_nilai += it.total_nilai;
      } else if (it.kategori === "Luar Solo") {
        summary.luar_penyedia++;
        summary.luar_transaksi += it.jumlah_transaksi;
        summary.luar_nilai += it.total_nilai;
      } else {
        summary.belum_penyedia++;
        summary.belum_transaksi += it.jumlah_transaksi;
        summary.belum_nilai += it.total_nilai;
      }
    }

    if (kategoriFilter && VALID_KATEGORI.has(kategoriFilter)) {
      list = list.filter((it: any) => it.kategori === kategoriFilter);
    }

    list.sort((a: any, b: any) => {
      if (sortBy === "nama") return a.nama_penyedia.localeCompare(b.nama_penyedia) * sortDir;
      if (sortBy === "transaksi") return (a.jumlah_transaksi - b.jumlah_transaksi) * sortDir || (b.total_nilai - a.total_nilai);
      if (sortBy === "kategori") return a.kategori.localeCompare(b.kategori) * sortDir || (b.total_nilai - a.total_nilai);
      return (a.total_nilai - b.total_nilai) * sortDir || a.nama_penyedia.localeCompare(b.nama_penyedia);
    });

    const total = list.length;
    return Api.ok({
      total,
      page,
      per_page: perPage,
      total_pages: Math.max(1, Math.ceil(total / perPage)),
      summary,
      items: list.slice((page - 1) * perPage, page * perPage),
      enums: {
        sumber_transaksi: [...enumTrSet].sort(),
        metode_pengadaan: [...enumMtSet].sort(),
        satker: Object.values(satkerMap).sort((a, b) => a.n.localeCompare(b.n)),
      },
    });
  }

  async saveKategori(p: Record<string, any>) {
    await this.ensureSchema();
    const actor = String(p._actor || "Admin").slice(0, 120);
    const items = Array.isArray(p.items)
      ? p.items
      : [{
          nama_penyedia: p.nama_penyedia,
          kategori: p.kategori,
          kota_kabupaten: p.kota_kabupaten,
          alamat: p.alamat,
          no_telepon: p.no_telepon,
          npwp: p.npwp,
          email: p.email,
          catatan: p.catatan,
        }];

    if (items.length === 0) throw new ApiException("Tidak ada penyedia dipilih.", 400);

    let saved = 0;
    for (const raw of items) {
      const nama = String(raw.nama_penyedia ?? "").trim();
      const key = normalizePenyediaKey(raw.penyedia_key || nama);
      if (!key || !nama) continue;
      const kat = String(raw.kategori ?? p.kategori ?? "Belum Diklasifikasi").trim();
      if (!VALID_KATEGORI.has(kat)) {
        throw new ApiException(`Kategori tidak valid: ${kat}`, 400);
      }

      const hasKota = raw.kota_kabupaten !== undefined;
      const hasAlamat = raw.alamat !== undefined;
      const hasTelp = raw.no_telepon !== undefined;
      const hasNpwp = raw.npwp !== undefined;
      const hasEmail = raw.email !== undefined;
      const hasCatatan = raw.catatan !== undefined;

      const kota = hasKota ? (String(raw.kota_kabupaten ?? "").trim() || null) : null;
      const alamat = hasAlamat ? (String(raw.alamat ?? "").trim() || null) : null;
      const telp = hasTelp ? cleanPhoneCsv(String(raw.no_telepon ?? "")) : null;
      const npwp = hasNpwp ? cleanNpwpCsv(String(raw.npwp ?? "")) : null;
      const email = hasEmail ? cleanEmailCsv(String(raw.email ?? "")) : null;
      const catatan = hasCatatan ? (String(raw.catatan ?? "").trim() || null) : null;

      await this.sql`
        INSERT INTO penyedia_profiles
          (penyedia_key, nama_penyedia, kategori, kota_kabupaten, alamat, no_telepon, npwp, email, catatan, sumber_info, updated_by, updated_at)
        VALUES (
          ${key}, ${nama}, ${kat},
          ${kota}, ${alamat}, ${telp}, ${npwp}, ${email}, ${catatan},
          'manual', ${actor}, NOW()
        )
        ON CONFLICT (penyedia_key) DO UPDATE SET
          nama_penyedia = EXCLUDED.nama_penyedia,
          kategori = EXCLUDED.kategori,
          kota_kabupaten = CASE WHEN ${hasKota} THEN ${kota} ELSE penyedia_profiles.kota_kabupaten END,
          alamat = CASE WHEN ${hasAlamat} THEN ${alamat} ELSE penyedia_profiles.alamat END,
          no_telepon = CASE WHEN ${hasTelp} THEN ${telp} ELSE penyedia_profiles.no_telepon END,
          npwp = CASE WHEN ${hasNpwp} THEN ${npwp} ELSE penyedia_profiles.npwp END,
          email = CASE WHEN ${hasEmail} THEN ${email} ELSE penyedia_profiles.email END,
          catatan = CASE WHEN ${hasCatatan} THEN ${catatan} ELSE penyedia_profiles.catatan END,
          sumber_info = 'manual',
          updated_by = ${actor},
          updated_at = NOW()`;
      saved++;
    }

    return Api.ok({ saved }, `${saved} penyedia berhasil diperbarui.`);
  }

  async importCsv(p: Record<string, any>) {
    await this.ensureSchema();
    const actor = String(p._actor || "Admin").slice(0, 120);
    const rows = p.data;
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new ApiException("Data CSV wajib diisi.", 400);
    }
    const overwrite = Boolean(p.overwrite ?? false);

    let imported = 0;
    let detectedSolo = 0;
    let detectedLuar = 0;
    let skipped = 0;

    // Agregasi per penyedia dulu dalam chunk agar tidak memicu query berulang untuk nama yang sama
    const mapByKey: Record<string, {
      key: string; nama: string; kota: string | null; alamat: string | null;
      no_telepon: string | null; npwp: string | null; email: string | null;
      explicitKat: string | null; catatan: string | null;
    }> = {};

    for (const rawRow of rows) {
      const row = N.normalizeHeaders(rawRow);
      const getField = (...candidates: string[]): string => {
        for (const c of candidates) {
          if (row[c] != null && String(row[c]).trim() !== "") return String(row[c]).trim();
        }
        for (const [k, v] of Object.entries(row)) {
          const kl = k.toLowerCase().replace(/[^a-z0-9]/g, "");
          if (candidates.some(c => kl === c.toLowerCase().replace(/[^a-z0-9]/g, ""))) {
            if (v != null && String(v).trim() !== "") return String(v).trim();
          }
        }
        return "";
      };

      const nama = getField("Nama Penyedia", "nama_penyedia", "penyedia", "nm_penyedia");
      if (!nama || nama === "-") continue;
      const key = normalizePenyediaKey(nama);
      if (!key) continue;

      // Cek format khusus BPBJ `penyedia realisasi.csv` (Kolom C: Surakarta, Kolom D: Luar Daerah SOLO)
      const rawColSolo = getField("Surakarta", "kolom_solo", "alamat_solo");
      const rawColLuar = getField("Luar Daerah SOLO", "Luar Daerah Solo", "luar_daerah_solo", "alamat_luar_solo");

      let kota = getField("Kota/Kabupaten", "Kabupaten/Kota", "kota_kabupaten", "kabupaten", "kota", "daerah", "asal_daerah", "kab_kota", "kd_kabupaten") || null;
      let alamat = cleanAlamatCsv(getField("Alamat Penyedia", "Alamat", "alamat_penyedia", "alamat"));
      const no_telepon = cleanPhoneCsv(getField("No. Telepon", "No Telepon", "no_telepon", "telepon", "telp", "no_telp", "hp", "no_hp"));
      const npwp = cleanNpwpCsv(getField("NPWP Penyedia", "NPWP", "npwp_penyedia", "npwp"));
      const email = cleanEmailCsv(getField("EMAIL", "Email", "email"));
      const katRaw = getField("Kategori", "kategori", "kategori_daerah", "domisili").toLowerCase();

      let explicitKat: string | null = null;
      let catatan: string | null = null;
      if (rawColSolo || rawColLuar) {
        if (rawColSolo && rawColLuar) {
          explicitKat = "Solo";
          alamat = cleanAlamatCsv(rawColSolo) ?? cleanAlamatCsv(rawColLuar) ?? alamat;
          catatan = `Dua kolom CSV terisi (Solo: ${rawColSolo}; Luar Solo: ${rawColLuar})`;
        } else if (rawColSolo) {
          explicitKat = "Solo";
          alamat = cleanAlamatCsv(rawColSolo) ?? alamat;
          if (!kota) kota = "Kota Surakarta";
        } else if (rawColLuar) {
          explicitKat = "Luar Solo";
          alamat = cleanAlamatCsv(rawColLuar) ?? alamat;
        }
      }
      if (!explicitKat) {
        if (katRaw === "solo" || katRaw === "kota surakarta" || katRaw === "surakarta") explicitKat = "Solo";
        else if (katRaw.includes("luar")) explicitKat = "Luar Solo";
      }
      if (!kota && explicitKat === "Solo") kota = "Kota Surakarta";

      if (!mapByKey[key]) {
        mapByKey[key] = { key, nama, kota, alamat, no_telepon, npwp, email, explicitKat, catatan };
      } else {
        if (!mapByKey[key].kota && kota) mapByKey[key].kota = kota;
        if (!mapByKey[key].alamat && alamat) mapByKey[key].alamat = alamat;
        if (!mapByKey[key].no_telepon && no_telepon) mapByKey[key].no_telepon = no_telepon;
        if (!mapByKey[key].npwp && npwp) mapByKey[key].npwp = npwp;
        if (!mapByKey[key].email && email) mapByKey[key].email = email;
        if (!mapByKey[key].explicitKat && explicitKat) mapByKey[key].explicitKat = explicitKat;
        if (!mapByKey[key].catatan && catatan) mapByKey[key].catatan = catatan;
      }
    }

    const entries = Object.values(mapByKey);
    if (entries.length === 0) {
      throw new ApiException("Kolom Nama Penyedia tidak ditemukan atau kosong pada CSV.", 400);
    }

    for (const item of entries) {
      const detected = item.explicitKat ?? detectKategoriSoloFromLocation(item.kota ?? "", item.alamat ?? "");
      const kat = detected ?? "Belum Diklasifikasi";
      if (kat === "Solo") detectedSolo++;
      else if (kat === "Luar Solo") detectedLuar++;

      const existing = await this.sql`
        SELECT kategori FROM penyedia_profiles WHERE penyedia_key = ${item.key} LIMIT 1`;
      if (existing.length > 0 && !overwrite && existing[0].kategori !== "Belum Diklasifikasi") {
        // Update metadata kota/alamat/telepon/npwp/email tanpa menimpa kategori yang sudah diklasifikasi manual
        await this.sql`
          UPDATE penyedia_profiles SET
            kota_kabupaten = COALESCE(${item.kota}, kota_kabupaten),
            alamat = COALESCE(${item.alamat}, alamat),
            no_telepon = COALESCE(${item.no_telepon}, no_telepon),
            npwp = COALESCE(${item.npwp}, npwp),
            email = COALESCE(${item.email}, email),
            catatan = COALESCE(${item.catatan}, catatan),
            updated_at = NOW()
          WHERE penyedia_key = ${item.key}`;
        skipped++;
        continue;
      }

      await this.sql`
        INSERT INTO penyedia_profiles
          (penyedia_key, nama_penyedia, kategori, kota_kabupaten, alamat, no_telepon, npwp, email, catatan, sumber_info, updated_by, updated_at)
        VALUES (
          ${item.key}, ${item.nama}, ${kat}, ${item.kota}, ${item.alamat}, ${item.no_telepon}, ${item.npwp}, ${item.email}, ${item.catatan},
          'csv_realisasi', ${actor}, NOW()
        )
        ON CONFLICT (penyedia_key) DO UPDATE SET
          nama_penyedia = EXCLUDED.nama_penyedia,
          kategori = CASE
            WHEN ${overwrite} OR penyedia_profiles.kategori = 'Belum Diklasifikasi' THEN EXCLUDED.kategori
            ELSE penyedia_profiles.kategori
          END,
          kota_kabupaten = COALESCE(EXCLUDED.kota_kabupaten, penyedia_profiles.kota_kabupaten),
          alamat = COALESCE(EXCLUDED.alamat, penyedia_profiles.alamat),
          no_telepon = COALESCE(EXCLUDED.no_telepon, penyedia_profiles.no_telepon),
          npwp = COALESCE(EXCLUDED.npwp, penyedia_profiles.npwp),
          email = COALESCE(EXCLUDED.email, penyedia_profiles.email),
          catatan = COALESCE(EXCLUDED.catatan, penyedia_profiles.catatan),
          sumber_info = 'csv_realisasi',
          updated_by = ${actor},
          updated_at = NOW()`;
      imported++;
    }

    return Api.ok({
      imported,
      skipped,
      detected_solo: detectedSolo,
      detected_luar_solo: detectedLuar,
    }, `${imported} penyedia diproses (${detectedSolo} Solo, ${detectedLuar} Luar Solo).`);
  }
}
