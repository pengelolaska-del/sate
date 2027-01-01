-- Migration: Admin Penyedia directory & Solo vs Luar Solo classification
CREATE TABLE IF NOT EXISTS penyedia_profiles (
  penyedia_key TEXT PRIMARY KEY,
  nama_penyedia TEXT NOT NULL,
  kategori TEXT NOT NULL DEFAULT 'Belum Diklasifikasi',
  kota_kabupaten TEXT,
  alamat TEXT,
  npwp TEXT,
  catatan TEXT,
  sumber_info TEXT NOT NULL DEFAULT 'manual',
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_penyedia_profiles_kategori ON penyedia_profiles (kategori);

ALTER TABLE public.penyedia_profiles ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.penyedia_profiles FROM anon, authenticated;
