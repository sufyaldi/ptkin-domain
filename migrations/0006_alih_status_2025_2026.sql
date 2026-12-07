-- Migration number: 0006  Alih status PTKIN 2025-2026
-- 2025 (Perpres 52-60/2025, diserahkan 26 Mei 2025): 9 IAIN -> UIN, 1 STAIN -> IAIN
-- 2026: IAIN Sultan Amai Gorontalo -> UIN (Perpres 48/2026), IAIN Kendari -> UIN Kendari (Perpres 49/2026)
-- Domain lama dipertahankan; bila kampus memakai domain baru, crawler mengisi kolom redirect_to.

UPDATE ptkin SET jenis='UIN', nama='UIN Abdul Muthalib Sangadji Ambon',      catatan='Alih status dari IAIN Ambon (2025)'        WHERE domain='iainambon.ac.id';
UPDATE ptkin SET jenis='UIN', nama='UIN Syekh Wasil Kediri',                 catatan='Alih status dari IAIN Kediri (2025)'       WHERE domain='iainkediri.ac.id';
UPDATE ptkin SET jenis='UIN', nama='UIN Sunan Kudus',                        catatan='Alih status dari IAIN Kudus (Perpres 53/2025)' WHERE domain='iainkudus.ac.id';
UPDATE ptkin SET jenis='UIN', nama='UIN Sultanah Nahrasiyah Lhokseumawe',    catatan='Alih status dari IAIN Lhokseumawe (2025)'  WHERE domain='iainlhokseumawe.ac.id';
UPDATE ptkin SET jenis='UIN', nama='UIN Madura',                             catatan='Alih status dari IAIN Madura (Perpres 52/2025)' WHERE domain='iainmadura.ac.id';
UPDATE ptkin SET jenis='UIN', nama='UIN Jurai Siwo Lampung',                 catatan='Alih status dari IAIN Metro (Perpres 57/2025)' WHERE domain='metrouniv.ac.id';
UPDATE ptkin SET jenis='IAIN', nama='IAIN Datuk Laksemana Bengkalis',        catatan='Alih status dari STAIN Bengkalis (2025)'   WHERE domain='stainbengkalis.ac.id';
UPDATE ptkin SET catatan='Alih status dari IAIN Ponorogo (Perpres 55/2025)'  WHERE domain='uinponorogo.ac.id';
UPDATE ptkin SET catatan='Alih status dari IAIN Palangka Raya (2025)'        WHERE domain='uin-palangkaraya.ac.id';
UPDATE ptkin SET catatan='Alih status dari IAIN Palopo (Perpres 59/2025)'    WHERE domain='uinpalopo.ac.id';
UPDATE ptkin SET jenis='UIN', nama='UIN Sultan Amai Gorontalo',              catatan='Alih status dari IAIN Sultan Amai (Perpres 48/2026)' WHERE domain='iaingorontalo.ac.id';
UPDATE ptkin SET jenis='UIN', nama='UIN Kendari',                            catatan='Alih status dari IAIN Kendari (Perpres 49/2026)' WHERE domain='iainkendari.ac.id';
