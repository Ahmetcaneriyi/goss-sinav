# GOSS — Uzakyol Vardiya Mühendisliği Çalışma Platformu

GASM / GOSS (Gemiadamları Online Sınav Sistemi) Uzakyol Vardiya Mühendisliği sınavlarına hazırlanan adaylar için tamamen ücretsiz, reklamsız ve açık kaynak olarak geliştirilmiş web tabanlı soru bankası ve deneme sınavı uygulamasıdır.

**Canlı Uygulama:** https://ahmetcaneriyi.github.io/goss-sinav/

---

## Soru Kaynağı ve Kapsam

Platformdaki temel soru havuzu, Telegram üzerindeki [GASM Çıkmış Sorular](https://t.me/gasmcikmissorular/156323) paylaşımından derlenen ve yapılandırılan sorulardan oluşmaktadır.

| Ders | Test Sayısı | Soru Sayısı | Deneme Kuralı |
| :--- | :---: | :---: | :--- |
| Deniz Hukuku ve Uluslararası Sözleşmeler | 2 | 277 | 20 Soru • 40 dk |
| Ana Makine Bakım ve Operasyon | 4 | 600 | 20 Soru • 50 dk |
| Yardımcı Makine Bakım ve Operasyon | 5 | 463 | 20 Soru • 40 dk |
| Denizcilik İngilizcesi | 6 | 1.803 | 20 Soru • 40 dk |
| **Toplam** | **17** | **3.143** | **Geçme Barajı: 70** |

---

## Özellikler

- **Serbest Çözüm:** Sabit sıralı çalışma, anlık arama (soru numarası, kelime veya şık içi), `1-10 / 1-50 / 1-100` sayfalama ve tek tıkla **Son Kaldığın Soruya Git** özelliği.
- **Süreli GOSS Deneme Sınavı:** Gerçek sınav süresine uygun geri sayım; **Standart Karma** veya **%35 Hata Havuzu Takviyeli Akıllı Sınav** seçenekleri ve geçmiş sınav sonuç tablosu.
- **Hata Havuzu (Pekiştirme Sistemi):** Yanlış yapılan sorular otomatik havuza düşer ve hata sayısına göre tekrar borcu biriktirir.
- **Yıldızlı Sorular:** Önemli soruları işaretleme, yıldızları koruyarak şık işaretlerini sıfırlayıp yeniden çözme imkânı.
- **Kişiye Özel Test ve Soru Yönetimi:** Mevcut testlere tekil veya toplu JSON soru ekleme/silme, yeni test yükleme, canlı soru düzenleme, `database.js` dışa/içe aktarma ve hazır **JSON Prompt** aracı.
- **Cihazlar Arası Bulut Eşleme:** Hesap açmadan `GOSS-XXXX` eşleme koduyla bilgisayar ve telefon arasında ilerleme, yıldız, hata havuzu ve kişisel test senkronizasyonu.
- **Mobil Uyumlu ve Çift Tema:** Açık / Koyu tema desteği; mobil tarayıcıdan *"Ana Ekrana Ekle"* ile tam ekran uygulama gibi kullanılabilir.

---

## Teknik Yapı

Proje harici bir framework veya build aracı gerektirmeden saf **HTML5, CSS3 ve Vanilla JavaScript** ile yazılmıştır.

- **Barındırma:** GitHub Pages (GitHub Actions statik dağıtım)
- **Yerel Depolama:** `localStorage` (çevrimdışı erişim ve hızlı yükleme)
- **Bulut Eşleme:** Firebase Realtime Database (REST API üzerinden kullanıcıya özel izole düğümler)

### Yerelde Çalıştırma

Depoyu klonlayın veya ZIP olarak indirip tüm dosyaları aynı klasöre çıkarın, ardından `index.html` dosyasını tarayıcıda açın.

---

## Hata Bildirimi ve Katkı

Soru metinlerinde yazım yanlışı, hatalı cevap anahtarı veya teknik bir sorun fark ederseniz **Issues** sekmesinden bildirebilir ya da doğrudan **Pull Request** gönderebilirsiniz. Ayrıntılar için [CONTRIBUTING.md](CONTRIBUTING.md) dosyasına göz atabilirsiniz.

> **Not:** Bu proje tamamen gönüllülük esasıyla ve kâr amacı gütmeden hazırlanmıştır. Herhangi bir resmi kurumla (UAB / GASM) bağı yoktur.

## Lisans

Bu proje [MIT Lisansı](LICENSE) altında lisanslanmıştır.
