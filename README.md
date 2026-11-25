# Paket dokumen pengembangan — Platform Digital Signage

Dua repo, masing-masing berisi `AGENTS.md` (baca pertama) dan `docs/`:
- `signage-server/` — dari SDD Server
- `signage-node/` — dari SDD Node
Keduanya memuat `docs/PROTOCOL_CONTRACT.md` yang IDENTIK (kontrak server–node). Urutan kerja: M0 kedua repo (kontrak + `packages/protocol` + simulator), lalu M2 server dan M1 node secara paralel, lalu uji lintas-repo (TESTING.md §4).
