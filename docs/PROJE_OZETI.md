# ClipForge Auto (ClipExe) — Proje Dokümantasyonu

Oyun ve yayın kayıtlarından (yerel dosya veya Twitch/Kick/YouTube linki) en komik ve en heyecanlı anları Hibrit AI ile tespit eden, 9:16 dikey Shorts formatına kırpan, kelime kelime parlayan karaoke altyazı ekleyen ve YouTube Shorts'a otomatik yükleyen otomasyon projesi.

## Klasör Yapısı

```text
clipforge-auto/
├── README.md                  # Hızlı başlangıç kılavuzu
├── docs/
│   └── PROJE_OZETI.md         # Bu doküman
├── brand/                     # ClipExe YouTube kanal görselleri (PP & Banner)
│   ├── clipexe_pp_minimal_1024x1024.png
│   ├── clipexe_banner_minimal_2560x1440.png
│   ├── clipexe_pp_1024x1024.png
│   └── clipexe_banner_2560x1440.png
├── config/
│   └── config.json            # Klip süresi, kadraj modu, webcam bölgesi, altyazı & yükleme ayarları
├── src/
│   ├── cli.ts                 # Komut satırı arayüzü (clip, watch, ui, auth:youtube, setup:ytdlp)
│   ├── server.ts              # Yerel Web Kontrol Paneli (http://localhost:3456)
│   ├── watcher.ts             # input/ klasörünü canlı izleyen otomasyon servisi
│   ├── config.ts              # Ortam değişkenleri ve ayar yükleyici
│   ├── types.ts               # TypeScript veri modelleri
│   ├── pipeline/
│   │   ├── runner.ts          # Uçtan uca iş akışı yöneticisi
│   │   ├── transcribe.ts      # Gemini 3.5 Transcribe (kelime bazlı zaman damgası)
│   │   ├── highlights.ts      # Hibrit AI: FFmpeg ses pikleri + Gemini 4 Hydrogen an seçici
│   │   ├── subtitles.ts       # Dinamik karaoke .ass altyazı + kanca kartı üretici
│   │   └── editor.ts          # FFmpeg 1080x1920 (split / blur / center) video render motoru
│   ├── uploaders/
│   │   ├── base.ts            # Platform bağımsız yükleyici arayüzü
│   │   └── youtube.ts         # Resmi YouTube Data API v3 (OAuth2) Shorts yükleyici
│   └── utils/
│       ├── ffmpeg.ts          # FFprobe, ses ayırma ve PCM ses enerjisi piki analizi
│       ├── ytdlp.ts           # Twitch/Kick/YouTube video indirici
│       └── state.ts           # İşlenen kaynaklar ve üretilen kliplerin kaydı (state.json)
├── public/
│   └── index.html             # Web kontrol paneli arayüzü
├── scripts/
│   └── smoke-test.ts          # Çevrimdışı uçtan uca doğrulama testi
├── bin/
│   └── yt-dlp.exe             # Otomatik kurulu yt-dlp aracı
├── input/                     # Yerel video giriş klasörü
├── output/                    # Üretilen 9:16 klipler (.mp4, .ass, .json)
└── processed/                 # İşlenen kaynak videoların taşındığı klasör
```

## Çalışma Akışı (Pipeline)

1. **Kaynak Alımı**: Yerel dosya (`input/`) veya URL (`yt-dlp`).
2. **Ses Enerjisi Analizi**: FFmpeg PCM analizi ile kahkaha, bağırma ve yüksek aksiyon pikleri çıkarılır.
3. **Kelime Bazlı Transkript**: `gemini-3.5-transcribe` ile Türkçe kelime zaman damgaları üretilir.
4. **Hibrit AI An Seçimi**: `gemini-4-hydrogen` ses pikleri + transkripti birleştirip kalite eşiği yüksek (`viralityScore >= 70`) tüm viral anları, başlık, kanca metni, açıklama ve hashtag'lerle seçer.
5. **Dikey Render + Karaoke Altyazı**: FFmpeg videoyu `1080x1920` (9:16) formatına (`split`, `blur` veya `center`) dönüştürür ve kelime kelime parlayan `.ass` altyazısını gömer.
6. **YouTube Shorts Yükleme**: OAuth2 ile yetkili YouTube kanalına `#Shorts` etiketiyle yükler.

## Temel Komutlar

```powershell
cd C:\Users\Scxletta\.gemini\antigravity\scratch\clipforge-auto

npm run build          # TypeScript derleme
npm run ui             # Web kontrol paneli (http://localhost:3456)
npm run watch          # input/ klasörünü sürekli izle
npm run auth:youtube   # 1 kerelik YouTube OAuth2 bağlantısı
npm run clip -- --url "<LINK>" --mode split --webcam bottom-left
npm run clip -- --file "./input/video.mp4" --mode blur
npm run test:smoke     # Çevrimdışı sistem testi
```
