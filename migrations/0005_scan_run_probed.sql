-- Migration number: 0005  Progres probing per scan (fan-out ke instance probe)
ALTER TABLE scan_run ADD COLUMN probed INTEGER DEFAULT 0;
