# ClipForge Auto — Oyun & Yayın Klip Otomasyonu

Oyun ve Twitch/Kick/YouTube yayın videolarından **en komik ve en heyecanlı anları** otomatik tespit eden, **9:16 dikey (Shorts/Reels/TikTok)** formata kırpan, **kelime kelime parlayan karaoke altyazı** ekleyen ve **YouTube Shorts'a otomatik yükleyen** uçtan uca otomasyon aracı.

## Özellikler

- **Çift Kaynak Desteği**: `input/` klasörünü canlı izleme (MP4/MKV/MOV/WEBM) + Twitch / Kick / YouTube URL indirme (`yt-dlp`).
- **Hibrit AI An Tespiti**:
  1. FFmpeg PCM ses enerjisi analizi (kahkaha, bağırma, tepki pikleri)
  2. **Gemini 3.5 Transcribe** (`gemini-3.5-transcribe`) ile kelime bazlı zaman damgalı Türkçe transkript
  3. **Gemini 4 Hydrogen** (`gemini-4-hydrogen`) ile yapılandırılmış JSON çıktılı viral an seçimi, başlık, kanca (hook), açıklama ve hashtag üretimi
- **Çoklu 9:16 Kadraj Modları**:
  - `split`: Üst %35 Webcam (sol-alt, sağ-alt, sol-üst, sağ-üst veya özel koordinat) + Alt %65 Oyun
  - `blur`: Tam 16:9 oyun görüntüsü + bulanık 9:16 arka plan
  - `center`: Ortadan 9:16 kırpma
- **Dinamik Karaoke Altyazı**: Aktif kelime sarı renkte ve yaylanan pop-up animasyonuyla vurgulanır; ilk 2.5 saniyede kanca başlık kartı görünür.
- **YouTube Shorts Otomatik Yükleme**: Resmi YouTube Data API v3 (OAuth2), `#Shorts` etiketi, Gaming kategorisi ve gizlilik kontrolü (`private` / `unlisted` / `public`).
- **Web Kontrol Paneli + CLI + Klasör İzleyici**.

## Hızlı Kurulum

1. Bağımlılıkları kurun:
   ```bash
   npm install
   npm run build
   ```
2. `.env.example` dosyasını `.env` olarak kopyalayıp anahtarlarınızı girin:
   - `GEMINI_API_KEY`: [Google AI Studio](https://aistudio.google.com/apikey) üzerinden alın.
   - `YOUTUBE_CLIENT_ID` & `YOUTUBE_CLIENT_SECRET`: Google Cloud Console → **YouTube Data API v3** etkinleştirin → **OAuth 2.0 Client ID** (Desktop veya Web, Redirect URI: `http://localhost:3457/oauth2callback`).
3. YouTube hesabınızı bir kerelik bağlayın:
   ```bash
   npm run auth:youtube
   ```
4. (Opsiyonel) Twitch/Kick/YouTube URL indirme için `yt-dlp` kurun (ilk URL indirmede otomatik de iner):
   ```bash
   npm run setup:ytdlp
   ```

## Kullanım

### 1) Web Kontrol Paneli (Önerilen)
```bash
npm run ui
```
Tarayıcıda `http://localhost:3456` adresini açın. URL yapıştırın veya `input/` klasöründeki videoyu seçin, kadraj modunu belirleyin, üretilen klipleri izleyip tek tıkla YouTube Shorts'a yükleyin.

### 2) Otomatik Klasör İzleyici (Tam Otomasyon)
```bash
npm run watch
```
`input/` klasörüne attığınız her oyun/yayın kaydı otomatik işlenir, klipler `output/` klasörüne çıkarılır (açıksa YouTube Shorts'a yüklenir) ve işlenen kaynak dosya `processed/` klasörüne taşınır.

### 3) Komut Satırı (Tek Seferlik)
```bash
# Yerel dosyadan bölünmüş ekran (Webcam + Oyun) Shorts üret
npm run clip -- --file ./input/yayin.mp4 --mode split --webcam bottom-left --max 3

# Twitch / Kick / YouTube linkinden üret ve YouTube Shorts'a (liste dışı) yükle
npm run clip -- --url "https://www.twitch.tv/..." --mode blur --upload --privacy unlisted
```

## Ayarlar

Varsayılan tüm ayarları (klip süresi, altyazı fontu/rengi, webcam konumu, otomatik YouTube yükleme) `config/config.json` dosyasından düzenleyebilirsiniz.
