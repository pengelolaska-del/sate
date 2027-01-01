-- Tambah kolom kontak penyedia (No. Telepon & Email) pada penyedia_profiles
ALTER TABLE public.penyedia_profiles
  ADD COLUMN IF NOT EXISTS no_telepon TEXT,
  ADD COLUMN IF NOT EXISTS email TEXT;
