# Katkıda Bulunma Rehberi

Bu proje denizcilik camiası ve GOSS sınav adayları için açık kaynak olarak geliştirilmektedir. Hatalı soruların düzeltilmesi, yeni çıkmış soruların eklenmesi veya arayüz iyileştirmeleri konusunda her türlü katkıya açıktır.

## 1. Hatalı Soru veya Cevap Anahtarı Bildirme

1. **Issues** sekmesine gidin ve yeni bir kayıt açın.
2. **Ders adı, Test adı ve Soru numarasını** belirtin (Örn: *Ana Makine • TEST 2 • Soru 46*).
3. Mevcut cevabın neden hatalı olduğunu ve doğru cevabın teknik/mevzuat gerekçesini kısaca yazın.

## 2. Yeni Soru veya Test Ekleme Formatı

Soru havuzuna eklenecek yeni kayıtların aşağıdaki JSON yapısına birebir uyması gerekir:

```json
[
  {
    "id": 1,
    "soru": "Soru metni buraya yazılır.",
    "secenekler": [
      "A) Birinci şık",
      "B) İkinci şık",
      "C) Üçüncü şık",
      "D) Dördüncü şık",
      "E) Beşinci şık"
    ],
    "dogru": "A",
    "aciklama": "Doğru cevabın kısa teknik açıklaması."
  }
]
```

## 3. Kod Katkısı (Pull Request)

1. Depoyu kendi hesabınıza **Fork** edin.
2. Değişikliklerinizi anlamlı bir dal (branch) üzerinde yapın (`fix/soru-duzeltme` veya `feat/yeni-ozellik`).
3. Değişikliklerin hem masaüstü hem mobil görünümde sorunsuz çalıştığını doğrulayıp **Pull Request** açın.
