# قرارداد Resolver امن Credential و Admission اولیه

تاریخ: 2026-12-09  
شاخه: `develop`

## تصمیم ذخیره‌سازی

برای هر Credential قابل‌بازیابی دو نوع داده مستقل نگهداری می‌شود:

1. `subscription_credentials.credential_ciphertext`: پاکت رمزگذاری‌شده حاوی شناسه VLESS و متن کامل کانفیگ مشتری. این داده فقط با سرویس رمزگشایی مجاز قابل استفاده است.
2. `subscription_credential_lookup_hashes`: HMAC-SHA256 از UUID نرمال‌شده، با Domain Separation و نسخه کلید. UUID خام در جدول Lookup ذخیره نمی‌شود.

Hash و Ciphertext در دو محل جدا هستند تا هم جست‌وجوی مستقیم UUID ممکن باشد و هم کانفیگ دقیق قبلی قابل بازیابی بماند. Hash ساده بدون کلید انتخاب نشده است؛ UUID تصادفی است، اما HMAC یک مرز دفاعی اضافه در برابر افشای صرف دیتابیس فراهم می‌کند.

## Migration 0010

فایل `migrations/0010_subscription_credential_lookup_hashes.sql` جدول زیر را اضافه می‌کند:
- `credential_id` با FK به Credential
- `key_version`
- `lookup_hash` با قالب Hex و طول ۶۴
- `created_at`
- کلید یکتا روی `(credential_id, key_version)`
- یکتایی `(key_version, lookup_hash)`

هویت رکورد تغییرناپذیر است و حذف رکورد Lookup از مسیر عادی SQL ممنوع است. در Rotation، Hash نسخه جدید اضافه می‌شود و Hashهای نسخه‌های قبلی برای سازگاری و ممیزی باقی می‌مانند. کلیدهای قبلی فقط تا وقتی در مجموعه کلیدهای مجاز Resolver هستند، برای Lookup پذیرفته می‌شوند.

## قرارداد پاکت رمزگذاری‌شده

پس از رمزگشایی، متن باید JSON دقیق با سه فیلد باشد:
- `schemaVersion: 1`
- `credentialUserId`: UUID معتبر
- `configText`: متن کامل کانفیگ صادرشده، حداکثر ۱۶ KiB

Resolver شناسه داخل پاکت را دوباره با HMACهای ذخیره‌شده تطبیق می‌دهد. در مسیر ورودی VLESS، UUID درخواست نیز باید با شناسه داخل پاکت برابر باشد. رمزگشایی ناموفق، نسخه ناشناخته، پاکت نامعتبر یا عدم تطابق Hash به رد درخواست منجر می‌شود.

رمزگذاری در `src/services/credential-crypto.ts` با AES-256-GCM و Web Crypto پیاده شده است:
- کلید ۳۲ بایتی Base64URL و دارای نسخه است؛
- IV تصادفی ۱۲ بایتی برای هر بار رمزگذاری ساخته می‌شود؛
- AAD به شناسه Credential، نسخه Credential و نسخه کلید متصل است تا جابه‌جایی Ciphertext میان رکوردها نامعتبر شود؛
- قالب Ciphertext برابر `v1.<iv-base64url>.<ciphertext-base64url>` است؛
- رمزگشایی فقط با نسخه ثبت‌شده انجام می‌شود و در صورت نبود کلید یا شکست احراز اصالت، مقدار `null` برمی‌گردد؛
- یک کلید `active` برای رمزگذاری و کلیدهای `verify_only` برای بازیابی رکوردهای قدیمی مجازند.

بااین‌حال، Provisioning امن کلیدهای واقعی، اتصال Secrets به Worker، سیاست Rotation عملیاتی و درج رمزنگاری‌شده Credential در جریان صدور هنوز پیاده نشده‌اند. Resolver عملیات رمزگشایی را از طریق `createCredentialDecryptor` دریافت می‌کند؛ هیچ کلید پیش‌فرض یا Secret آزمایشی در Production تعریف نشده است.

## Admission اجباری

Resolver فقط در صورت برقرار بودن تمام موارد زیر کانفیگ را برمی‌گرداند:
- کاربر فعال؛
- Subscription متعلق به همان کاربر و دارای وضعیت `active`؛
- زمان شروع رسیده و زمان انقضا هنوز نرسیده؛
- Credential متعلق به Subscription و دارای وضعیت `active`؛
- Assignment فعال؛
- Worker فعال و دارای `service_url`؛
- Cloudflare Account فعال؛
- Lookup Hash و پاکت رمزگشایی‌شده با هم منطبق باشند.

دو ورودی وجود دارد:
- `resolveActiveCredentialByVlessUserId`: برای احراز UUID درخواست ورودی VLESS؛
- `resolveActiveCredentialForCustomerSubscription`: برای بازیابی کانفیگ در ربات، با کنترل مالکیت Subscription.

در هر دو مسیر، وضعیت در لحظه درخواست از D1 خوانده می‌شود؛ Cache قدیمی مجوز تحویل نیست. وضعیت منقضی‌شده حتی اگر هنوز در ستون `status` به‌روزرسانی نشده باشد، به‌دلیل شرط زمان رد می‌شود.

## Rotation کلید Lookup

- دقیقاً یک کلید با وضعیت `active` لازم است.
- کلیدهای قدیمی می‌توانند `verify_only` باشند و برای رکوردهای قبلی Lookup انجام دهند.
- هنگام صدور Credential جدید فقط کلید active برای درج Hash استفاده می‌شود.
- کلید verify_only فقط پس از اثبات اینکه هیچ Credential فعال یا قابل‌قبولی به آن وابسته نیست، از Runtime خارج می‌شود.
- هیچ Secret در D1، Log یا Outbox قرار نمی‌گیرد.

## محدودیت فعلی

این مرحله فقط Migration و مرز Resolver را اضافه می‌کند. هنوز:
- رمزنگاری/رمزگشایی واقعی و Provisioning کلید پیاده نشده؛
- جریان صدور Credential و درج Lookup Hash به Resolver متصل نشده؛
- ارسال مجدد از Telegram به این Resolver وصل نشده؛
- Resolver به Worker Entry یا مسیر VLESS متصل نشده؛
- Stream Lease و Usage Producer کامل نشده‌اند.

تا تکمیل Key Management و مسیر صدور Credential، این Resolver قابل فعال‌سازی در Production نیست. Deploy Guard باید همچنان فعال بماند.


## اتصال تغییرناپذیر Credential به Assignment — Migration 0011

کانفیگ مشتری به Endpoint همان Worker صادرکننده وابسته است؛ بنابراین Credential فقط به Subscription محدود نمی‌شود. Migration 0011 دو ستون `assignment_id` و `worker_id` را به `subscription_credentials` اضافه می‌کند.

- هر Credential جدید باید به Assignment فعال همان Subscription و Worker متناظر متصل باشد.
- درج Credential جدید بدون Ciphertext قابل‌بازیابی یا بدون این اتصال در Trigger رد می‌شود.
- هویت Assignment/Worker پس از درج تغییرناپذیر است.
- Resolver فقط زمانی کانفیگ را برمی‌گرداند که همان Assignment ثبت‌شده هنوز فعال باشد و Worker و Account نیز فعال باشند.
- رکوردهای قدیمی با این دو ستون NULL به‌صورت خودکار حدس زده یا Backfill نمی‌شوند و Resolver آن‌ها را رد می‌کند.

در Failover، کانفیگ متصل به Assignment قبلی دیگر از Resolver قابل تحویل نیست. پس از ایجاد Assignment جدید، باید Credential/کانفیگ جدید برای همان اشتراک صادر شود؛ Credential قبلی پس از اجرای مسیر رسمی Rotation/Revocation دیگر قابل بازیابی نخواهد بود. این رفتار مانع ارسال کانفیگ دارای Endpoint قدیمی می‌شود.

این تغییر فقط Migration و کنترل Resolver است؛ مسیر صدور Credential جدید و Rotation عملیاتی هنوز پیاده نشده است.


## کنترل تغییر Endpoint Worker

اعتبار کانفیگ فقط هنگام صدور بررسی نمی‌شود. Resolver در هر بار بازیابی، میزبان داخل VLESS URI را دوباره با `workers.service_url` همان Assignment مقایسه می‌کند و الزام TLS/WebSocket و UUID را نیز کنترل می‌کند. اگر Endpoint Worker پس از صدور تغییر کرده باشد، کانفیگ قدیمی با `credential_payload_invalid` رد می‌شود و به مشتری تحویل داده نمی‌شود.

اعتبارسنجی مشترک در `src/services/vless-config-validation.ts` قرار دارد و هم سرویس صدور و هم Resolver از آن استفاده می‌کنند.


## تطبیق دقیق Endpoint Metadata — Migration 0013

Migration 0013 ستون nullable با نام `workers.vless_endpoint_metadata_json` اضافه می‌کند. قرارداد نسخه ۱ در `src/services/vless-endpoint-metadata.ts` تعریف شده است و شامل schemaVersion، protocol، transport، publicBaseUrl، webSocketPath، endpointRevision و مقادیر اختیاری TLS SNI و WebSocket Host است.

Resolver اکنون علاوه بر `service_url`، این metadata را نیز الزام می‌کند و کانفیگ را از نظر موارد زیر تطبیق می‌دهد:
- HTTPS origin و hostname؛
- WebSocket path دقیق؛
- فقط queryهای allowlist شده و بدون پارامتر تکراری؛
- تطبیق SNI و Host فقط در صورت تعریف صریح در metadata؛
- UUID و نوع VLESS/TLS/WebSocket.

نبود metadata، JSON نامعتبر، path تغییرکرده یا پارامتر ناسازگار به رد بازیابی منجر می‌شود. هیچ Backfill خودکاری برای Workerهای قبلی انجام نشده است؛ مسیر یا Host قدیمی از روی کانفیگ‌ها حدس زده نمی‌شود.

**محدودیت اعتماد:** وجود JSON معتبر در D1 به‌تنهایی اثبات نمی‌کند که نویسنده آن Provider مورداعتماد است یا Route واقعاً در Worker نصب شده است. Provider اجرایی و مسیر Provisioning که metadata را از استقرار واقعی تولید و ثبت کند هنوز وجود ندارد. تا آن زمان ستون باید NULL بماند و صدور/بازیابی VLESS برای Worker فاقد metadata عمداً fail-closed است.

تست Worker Runtime در CI شماره `48339158362` موفق شد: 30 فایل و 510 تست، Typecheck و Deploy Guard. تست زنجیره Migration 0001..0013 در CI شماره `48339158281` نیز موفق بود. این‌ها تست محلی Worker Runtime/SQLite هستند، نه Production D1 یا Edge واقعی.
