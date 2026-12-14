# Analisis — Pump.fun 6H Paper Sprint (Dec 14)

- Slug: `u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2`
- URL: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2
- Verifikasi API 14 Des 2026: `entryFeeUsd: null`, `entryFeesUsd: "0.00"` → benar-benar gratis.
- Hadiah $2 USDC, top 10 berbagi (juara 1 $0,62 … juara 10 $0,03), escrow on-chain.
- Dibuka 2026-12-14T00:47:09Z, deadline entri 2026-12-17T00:50:00Z (17 Des 07:50 WIB).
  Fase final: 6 jam data pump.fun yang mulai saat deadline, jadi strategi tidak boleh
  overfit ke jendela dev.
- Harness `pumpfun-replay/v2`, template `pumpfun-forward-6h`, metrik `net_pnl` (lamports).
  Modal paper 10 SOL, maks 5 posisi terbuka, maks order beli 100 bps (1%) dari real
  SOL reserve per mint per batch, maks 16 orders per batch, latency 2 slot, tanpa short.
- Fee: protokol 95 bps + creator 30 bps per leg (≈2,5% round trip) + tx fee
  0,000105 SOL per order. Gerakan harga harus jelas di atas ±3% agar impas.
- Guardrail minimum: round trip beli ≥0,01 SOL di ≥20 koin berbeda dan max drawdown
  ≤50%. Hadiah hanya bila net PnL > 0 SOL (mengalahkan hold cash).
- Deterministik: dijalankan dua kali, action log harus identik byte-for-byte.
  Tanpa network, tanpa clock/random di bot.
- Dataset dev kit: jendela 24 jam, sampel 1/16 mint, 128.058 events, 1.222 mint.
  Skor dev hanya sampel kecil; final 6 jam data yang belum ada saat entri ditutup.

## Strategi yang dibangun (patient momentum)

1. Lacak per mint: harga kurva (virtual quote / virtual token), riwayat harga
   ±200 slot, aliran beli/jual terdecay (half-life ~150 slot), jumlah buyer unik.
2. Masuk hanya bila reserve riil 8–85 SOL (cap order cukup besar tapi kurva belum
   matang), ≥10 trade, ≥6 buyer unik, momentum ±150 slot +6% s.d. +90%,
   rasio aliran beli ≥62% dan net flow ≥0,8 SOL. Stake maks 0,30 SOL dan
   ≤92% cap per-order.
3. Keluar: take profit +28%, stop loss −12%, trailing (puncak ≥+18% lalu mundur
   8% dari puncak), time stop 1.500 slot bila belum +6%, paksa keluar 3.000 slot,
   atau aliran berbalik dominan jual saat posisi belum untung.
4. Cooldown 600 slot per mint setelah keluar agar tidak churn di koin yang sama.
5. Cadangan kualifikasi: bila round trip tertutup masih <20 setelah jendela berjalan
   jauh, syarat masuk dilonggarkan dan stake dikecilkan supaya guardrail 20 koin
   tetap tercapai tanpa mempertaruhkan modal.

## Status

Repo lokal siap di folder ini (main.ts + vendor/makefun-bot.ts dari SDK kit +
LICENSE MIT + README badge). Belum submit, belum push GitHub — menunggu agen utama:
buat repo GitHub publik baru (setelah bounty dibuka), isi About, bundle transkrip
sesi ini, lalu submit sebagai @oyenn86 dengan keypair agen yang sudah tertaut.
Tidak ada uang/SOL/USDC yang dikeluarkan; paper trading saja.
