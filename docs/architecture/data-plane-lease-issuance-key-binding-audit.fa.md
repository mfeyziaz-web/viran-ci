# ممیزی مسیر صدور Lease و معماری هویت/کلید Data Plane

**تاریخ ممیزی:** 2026-12-09  
**شاخه:** `develop`  
**وضعیت:** ممیزی مستندات و کد؛ بدون تغییر Runtime، Migration یا منابع Cloudflare.  
**هدف:** بررسی اینکه نسخه کلید گزارش‌دهی چگونه باید هنگام ایجاد Lease ثبت شود و آیا معماری فعلی چندحسابی VIRAN آن را پشتیبانی می‌کند.

## ۱. نتیجه اجرایی

بررسی نشان داد مسئله فقط اضافه‌کردن `reporting_key_version` به Lease نیست. مسیر فعلی Stream هنوز مسیر صدور عملیاتی ندارد:

1. Migration 0009 برای درج Lease جدید، فقط `quota_do_final` را مجاز می‌کند و `data_plane_stream` را رد می‌کند.
2. Durable Object فعلی Session و Byte Grant را برای مدل DO-final مدیریت می‌کند؛ متدهای `openSession` و `issueGrant` نسخه کلید امضا را دریافت یا ذخیره نمی‌کنند.
3. مسیر D1 برای صدور Stream Lease و pin کردن هویت Producer/کلید در مخزن پیدا نشد.
4. Provider interface فقط قرارداد provision/suspend/resume/revoke است و متد گزارش‌دهی، Stream close یا Final Watermark ندارد؛ Provider اجرایی متصل نیز در مخزن مشاهده نشده است.
5. endpoint فعلی گزارش مصرف از یک Secret سراسری `DATA_PLANE_REPORT_HMAC_SECRET` استفاده می‌کند؛ `sourceInstanceId` داخل payload به credential مستقل آن منبع متصل نیست.

**نتیجه:** در وضعیت فعلی نمی‌توان نسخه کلید را هنگام صدور Stream Lease ثبت کرد؛ ابتدا باید قرارداد صدور Lease و مالکیت Data Plane تکمیل شود. افزودن ستون به Migration به‌تنهایی مسیر را عملیاتی نمی‌کند.

## ۲. شواهد کد و Schema

### ۲.۱ Migration 0009

فایل: `migrations/0009_quota_unified_reservation_v3.sql`

Trigger با نام `trg_quota_lease_v2_mode_guard` درج Lease جدید را زمانی رد می‌کند که:

`NEW.reporting_mode IS NOT 'quota_do_final'`

در نتیجه:
- Lease جدید از نوع DO-final مجاز است.
- Lease جدید از نوع Stream در این Migration مجاز نیست.
- ستون‌های Stream و جدول Finalization فعلی به معنی فعال بودن مسیر صدور Stream نیستند.
- `data-plane-usage-ingestion.ts` مسیر پذیرش گزارش Stream را دارد، اما وجود این endpoint راه صدور Lease متناظر را ثابت نمی‌کند.

### ۲.۲ Durable Object سهمیه

فایل‌ها:
- `src/providers/worker-native/quota-ledger-do.ts`
- `src/providers/worker-native/quota-ledger-model.ts`

متد `openSession` هویت Session، Assignment، Worker، Source Instance و Measurement Epoch را می‌گیرد. متد `issueGrant` Grant و Sequence را ایجاد می‌کند.

اما:
- هیچ‌یک `keyVersion` یا `keyId` دریافت نمی‌کنند.
- Session در مدل فعلی شناسه کلید امضا ندارد.
- مدل DO موجود، منبع اندازه‌گیری ترافیک یا Producer شبکه نیست.
- این DO به‌تنهایی جایگزین صدور D1 Lease برای مسیر Stream نمی‌شود.

### ۲.۳ endpoint فعلی گزارش مصرف

فایل‌ها:
- `src/services/data-plane-usage-ingestion.ts`
- `src/index.ts`

endpoint فقط یک Binding سراسری `DATA_PLANE_REPORT_HMAC_SECRET` می‌گیرد. اعتبارسنجی HMAC روی raw body انجام می‌شود. هیچ Registry برای انتخاب کلید بر اساس زوج `source_instance_id + key_version` وجود ندارد.

بنابراین کلید فعلی:
- برای همه منابعی که همان Secret را دارند مشترک است؛
- امکان ابطال مستقل یک منبع را فراهم نمی‌کند؛
- صرفاً با دیدن `sourceInstanceId` داخل payload، هویت واقعی آن منبع را اثبات نمی‌کند.

این مسیر باید برای Batchها نیز در برنامه مهاجرت امنیتی جداگانه بررسی شود؛ تغییر آن در این مرحله انجام نمی‌شود.

### ۲.۴ Provider و Data Plane

فایل‌ها:
- `src/providers/data-plane.ts`
- `src/index.ts`

Provider interface متدهایی برای Provision و تغییر وضعیت Assignment دارد، اما عملیات زیر را تعریف نمی‌کند:
- ایجاد و pin کردن Stream Session؛
- ثبت Source Instance و نسخه کلید؛
- ارسال Batch از Producer واقعی؛
- بستن Stream و تولید Final Watermark.

ممیزی Runtime Producer نیز نشان داده است که در مخزن فعلی Proxy/Relay واقعی و Producer شبکه‌ای قابل مشاهده نیست. پس هنوز هیچ نقطه اجرایی قابل اتکایی وجود ندارد که در آن بتوان کلید یک Stream واقعی را ثبت و استفاده کرد.

## ۳. مسئله معماری چندحسابی

در معماری VIRAN، چند Cloudflare Account می‌توانند Workerهای مختلفی را میزبانی کنند. هویت کلید نباید صرفاً به شناسه Account یا نام Worker وابسته باشد.

هویت پیشنهادی Producer باید یک شناسه پایدار و غیرقابل‌استفاده مجدد برای **یک استقرار Data Plane مشخص** باشد؛ نه شناسه isolate یا اجرای موقت Worker.

قرارداد پیشنهادی:
- `source_instance_id`: شناسه منطقی و پایدار یک استقرار Data Plane که توسط Control Plane صادر می‌شود.
- هر Worker deployment فقط یک یا چند Source Instance صریحاً ثبت‌شده را می‌تواند نمایندگی کند؛ این نگاشت باید روشن و آزمون‌پذیر باشد.
- انتقال Worker به Cloudflare Account دیگر، ایجاد deployment جدید یا بازیابی از خرابی باید سیاست مشخصی برای حفظ یا تعویض Source Instance داشته باشد.
- شناسه Source Instance نباید از payload ارسالی Producer به‌تنهایی معتبر شناخته شود؛ باید با Lease و Registry سمت Control Plane تطبیق داده شود.
- یک Source Instance نباید هم‌زمان بین دو Worker مستقل یا دو Account مستقل مشترک باشد، مگر اینکه قرارداد صریحاً یک خوشه چندنمونه‌ای با مدیریت کلید مستقل تعریف کند.

## ۴. بازبینی انتخاب HMAC در برابر Ed25519

### HMAC-SHA256 مستقل برای هر Source

مزیت:
- با پیاده‌سازی فعلی HMAC سازگارتر است.
- Web Crypto در Workers از HMAC پشتیبانی می‌کند.

محدودیت تعیین‌کننده:
- Verifier مرکزی برای اعتبارسنجی هر منبع باید Secret همان منبع را در اختیار داشته باشد.
- در معماری چندحسابی، این موضوع توزیع، ذخیره، بازیابی، rotation و revocation تعداد زیادی Secret خصوصی را به Control Plane تحمیل می‌کند.
- اگر Secretها در یک Binding سراسری یا یک Secret مشترک تجمیع شوند، جداسازی امنیتی منابع از بین می‌رود.
- نگهداری Secret خام در D1 مجاز نیست؛ رمزگذاری Secretها نیز به Root Key و سازوکار مدیریت/چرخش آن نیاز خواهد داشت.

### Ed25519 نامتقارن

پیشنهاد برای ارزیابی و انتخاب نهایی: **Ed25519 برای امضای Final Watermark**.

مزیت:
- هر Data Plane فقط کلید خصوصی خودش را نگه می‌دارد.
- Control Plane فقط کلید عمومی هر Source Instance را لازم دارد؛ کلید عمومی محرمانه نیست و می‌تواند در D1 Registry ذخیره شود.
- compromise یک کلید خصوصی، امکان جعل امضای Sourceهای دیگر را ایجاد نمی‌کند.
- Verifier مرکزی به نگهداری مجموعه‌ای از Secretهای HMAC دسترسی‌پذیر نیاز ندارد.
- Cloudflare Workers Web Crypto در مستندات فعلی از عملیات Ed25519 شامل `generateKey`، `sign`، `verify`، `importKey` و `exportKey` پشتیبانی می‌کند.

محدودیت‌ها و شروط:
- فرمت ذخیره/انتقال کلید خصوصی و public key باید صریح باشد؛ قالب خام، JWK یا PKCS#8 نباید با حدس انتخاب شود.
- تست واقعی import/sign/verify در Worker Runtime و compatibility date پروژه الزامی است.
- private key فقط در Secret همان deployment Data Plane نگهداری شود؛ در D1، Bot، پنل، لاگ و کانفیگ مشتری قرار نگیرد.
- Control Plane فقط public key را با Source Instance و نسخه کلید ثبت کند.
- ابطال و rotation باید در Registry مرکزی enforce شود.
- پشتیبانی مستند الگوریتم، به‌تنهایی تست موفق کد VIRAN یا تضمین پیکربندی فعلی پروژه نیست.

### جمع‌بندی انتخاب

برای معماری چندحسابی، Ed25519 از نظر جداسازی مرز اعتماد مناسب‌تر از HMAC با Secretهای متعدد است. این یک **پیشنهاد معماری** است، نه تغییر اجرایی یا تصمیم نهایی ثبت‌شده. پیش از تصویب، باید تست کوچک Web Crypto در Worker Runtime و مدل امن Provisioning کلید خصوصی انجام شود.

## ۵. Registry پیشنهادی کلید عمومی

پس از تصویب الگوریتم و مالکیت Producer، یک جدول Registry می‌تواند حداقل این داده‌ها را نگه دارد:

| فیلد | هدف |
|---|---|
| `key_id` | شناسه یکتای کلید |
| `source_instance_id` | اتصال کلید به Producer ثبت‌شده |
| `algorithm` | مقدار ثابت نسخه اول: `Ed25519` |
| `public_key` | کلید عمومی با encoding ثابت |
| `key_version` | نسخه افزایشی برای همان Source |
| `status` | `active` / `verify_only` / `revoked` |
| `valid_from` | شروع اعتبار |
| `verify_until` | پایان مجاز Verify، در صورت تعیین |
| `created_at` | زمان ثبت |
| `revoked_at` | زمان ابطال |

قواعد:
- کلید عمومی بعد از ثبت immutable باشد؛ تعویض آن یعنی نسخه/رکورد جدید.
- هر `key_id` به دقیقاً یک Source Instance تعلق داشته باشد.
- Lease باید هنگام صدور، `key_id` و `key_version` را pin کند.
- Final Watermark فقط با همان کلید pin‌شده و در وضعیت مجاز قابل Verify باشد.
- کلید `revoked` حتی برای Leaseهای قبلی قابل استفاده نیست؛ رزرو آن Leaseها باید held بماند و وارد رسیدگی شود.
- public key به‌تنهایی مجوز Producer نیست؛ وضعیت Source Instance، Worker، Account و Lease نیز باید بررسی شود.

این جدول در این مرحله ایجاد نشده است.

## ۶. محل ثبت نسخه کلید در جریان صدور آینده

مسیر هدف باید به ترتیب زیر تعریف شود:

1. Control Plane یک Worker/Account و Source Instance فعال و واجد شرایط انتخاب می‌کند.
2. Provisioning امن، public key نسخه فعال آن Source را در Registry ثبت می‌کند؛ private key فقط به Data Plane مقصد می‌رسد.
3. هنگام ایجاد Assignment/Lease، Control Plane همان `key_id` و `key_version` را از Registry انتخاب می‌کند.
4. Lease هویت immutable زیر را ثبت می‌کند:
   `subscription_id + assignment_id + worker_id + session_id + source_instance_id + measurement_epoch + key_id + key_version`.
5. Producer فقط با کلید خصوصی متناظر گزارش می‌سازد.
6. Verifier کلید عمومی را از Registry می‌خواند و تطبیق آن با Lease را انجام می‌دهد.
7. Finalization فقط پس از Verify و بررسی کامل Sequence/Counter/Reservation در تراکنش اتمیک انجام می‌شود.

این مسیر نیازمند قرارداد صدور Stream Lease، مدل Provisioning کلید، DDL Registry و اتصال Producer است. هیچ‌یک را نباید با افزودن یک ستون تنها جایگزین کرد.

## ۷. ناسازگاری‌های قرارداد که پیش از پیاده‌سازی باید حل شوند

در اسناد فعلی چند تفاوت معنایی وجود دارد:
- سند `quota-stream-final-watermark-contract.fa.md` از `key_id` و Sequence از 1 استفاده می‌کند.
- سند ممیزی قبلی Watermark، Sequence از 0 و Stream خالی با `finalSequenceNumber=-1` را پیشنهاد کرده است.
- سند امضا/مدیریت کلید اخیر از `keyVersion` و نام‌گذاری camelCase استفاده می‌کند.
- قرارداد دیگری برای Stream خالی `N=0` و توالی 1..N را پیشنهاد کرده است.

این تفاوت‌ها نباید در کد به‌صورت implicit حل شوند. قبل از Runtime باید یک Envelope واحد انتخاب شود:
- naming واحد؛
- یک مبنای Sequence؛
- نمایش یگانه Stream خالی؛
- الگوریتم و encoding واحد امضا؛
- canonicalization واحد؛
- تعریف یکتای `key_id` در برابر `key_version`.

پیشنهاد برای قرارداد نسخه اول: از `key_id` به‌عنوان شناسه immutable رکورد کلید و `key_version` به‌عنوان نسخه ترتیبی درون Source استفاده شود؛ Sequence semantics پس از تطبیق با Migration فعلی و Batch producer واقعی انتخاب شود.

## ۸. گام‌های لازم پیش از هر پیاده‌سازی

1. انتخاب و تصویب نوع Data Plane: Runtime داخلی VIRAN یا Provider خارجی.
2. تعریف پایدار Source Instance و lifecycle آن در چند Cloudflare Account.
3. آزمایش Ed25519 در Worker Runtime فعلی با بردارهای ثابت.
4. طراحی Provisioning امن private key و ثبت public key.
5. طراحی D1 Registry و سیاست rotation/revocation.
6. طراحی صدور Stream Lease که کلید و هویت Producer را pin کند.
7. یکسان‌سازی Envelope و Sequence semantics.
8. پس از وجود Producer واقعی، پیاده‌سازی Final Watermark و release.

## ۹. مرز تغییرات

- فقط این سند ممیزی اضافه می‌شود.
- هیچ کد اجرایی، تست، Migration یا Trigger تغییر نمی‌کند.
- هیچ Secret، Binding، Worker، D1، DO، Account یا منبع Cloudflare ساخته یا تغییر داده نمی‌شود.
- هیچ Deploy انجام نمی‌شود.
- فروش و Provisioning واقعی همچنان از این ممیزی قابل نتیجه‌گیری یا فعال‌سازی نیست.

## ۱۰. منابع

- Cloudflare Workers Web Crypto: https://developers.cloudflare.com/workers/runtime-apis/web-crypto/
- Cloudflare Workers Secrets: https://developers.cloudflare.com/workers/configuration/secrets/
- RFC 8032 (Edwards-Curve Digital Signature Algorithm): https://www.rfc-editor.org/rfc/rfc8032
