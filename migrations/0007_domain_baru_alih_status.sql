-- Migration number: 0007  Domain baru hasil alih status (terdeteksi dari redirect/scan Des 2026)
INSERT OR IGNORE INTO ptkin (domain, nama, jenis, provinsi, catatan) VALUES
('uinsuku.ac.id','UIN Sunan Kudus','UIN','Jawa Tengah','Domain baru; domain lama iainkudus.ac.id'),
('uinkediri.ac.id','UIN Syekh Wasil Kediri','UIN','Jawa Timur','Domain baru; domain lama iainkediri.ac.id'),
('kampusmelayu.ac.id','IAIN Datuk Laksemana Bengkalis','IAIN','Riau','Domain baru; stainbengkalis.ac.id tidak resolve');
UPDATE ptkin SET aktif = 0, catatan = 'Domain lama, tidak resolve; diganti kampusmelayu.ac.id' WHERE domain = 'stainbengkalis.ac.id';
