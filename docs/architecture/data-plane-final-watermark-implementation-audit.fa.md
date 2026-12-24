# ممیزی پیاده‌سازی واقعی Data Plane Usage و آمادگی Final Watermark

**وضعیت:** ممیزی کد موجود در شاخه `develop`؛ بدون تغییر کد یا Schema.  
**تاریخ ممیزی:** 2026-12-09  
**دامنه:** دریافت Usage، هویت Stream، امضا، ترتیب Batch، Triggerهای D1 و قابلیت تولید Watermark.  
**مرز اجرا:** فقط سند معماری؛ بدون Migration، تغییر تست، Cloudflare resource یا Deploy.

## 1. جمع‌بندی اجرایی

VIRAN در کد فعلی یک مسیر دریافت گزارش مصرف افزایشی دارد، اما هنوز Data Plane عملیاتیِ اثبات‌شده یا قرارداد Final Watermark پیاده‌سازی نشده است.

نتیجه اصلی:
- گزارش‌های افزایشی شامل هویت Lease و Stream، sequence، Upload/Download و observed timestamp هستند.
- endpoint گزارش را با HMAC-SHA256 روی بدنه خام HTTP احراز می‌کند.
- D1 Batch و Triggerها برای ثبت گزارش و اعمال سهمیه استفاده می‌شوند.
- اما sequence continuity، watermark نهایی، شمارنده تجمعی نهایی، بستن غیرقابل‌بازگشت epoch و release مبتنی بر اثبات کامل بودن وجود ندارند.
- کلید HMAC در مدل فعلی یک secret مشترک سراسری است و هویت منبع داخل payload به credential مستقل و ثبت‌شده برای همان منبع متصل نشده است.
- قرارداد provider فعلی گزارش مصرف را به‌عنوان قابلیت اعلام می‌کند، اما متد عملیاتی ارسال/تولید Usage Report در interface وجود ندارد؛ provider واقعی متصل‌شده نیز در این مخزن مشاهده نشد.

**نتیجه:** قرارداد Final Watermark از نظر هدف معماری مفید است، اما برای انطباق با پیاده‌سازی فعلی باید قبل از Migration اصلاح و مرحله‌بندی شود. فعال‌کردن release خودکار Stream در وضعیت فعلی ایمن نیست.

## 2. فایل‌های واقعی بررسی‌شده

| فایل | نقش |
|---|---|
| `src/providers/data-plane.ts` | قرارداد provider و مدل گزارش مصرف |
| `src/services/data-plane-usage-ingestion.ts` | parser، HMAC verification، idempotency و ثبت D1 |
| `src/index.ts` | اتصال endpoint به Worker entrypoint |
| `migrations/0001_initial_schema.sql` | جداول Lease/Batch و Triggerهای حسابداری |
| `migrations/0007_usage_stream_identity.sql` | افزودن source instance و measurement epoch |
| `migrations/0008_usage_stream_identity_immutability.sql` | جلوگیری از تغییر هویت Batch پس از دریافت |
| `test/data-plane-usage-ingestion.test.ts` | تست parser و امضای HMAC |
| `test/data-plane-provider.test.ts` | تست قرارداد provider و validation گزارش |

## 3. آنچه اکنون واقعاً پیاده‌سازی شده است

### 3.1 قالب گزارش افزایشی

`DataPlaneUsageReport` شامل این فیلدهاست:
- `batchId`, `idempotencyKey`
- `sourceInstanceId`, `measurementEpoch`
- `sequenceNumber`
- `subscriptionId`, `assignmentId`, `workerId`, `leaseId`
- `bytesUp`, `bytesDown`
- `observedAt`

Parser فقط همین فیلدهای شناخته‌شده را می‌پذیرد، رشته‌های هویتی و اعداد صحیح امن را اعتبارسنجی می‌کند و Upload + Download را بدون تبدیل واحد جمع می‌زند.

### 3.2 مسیر HTTP و امضا

مسیر در `src/index.ts` به `handleDataPlaneUsageRequest` متصل است:
- `POST /internal/data-plane/usage`
- `application/json`
- سقف بدنه 16 KiB
- هدر `X-Viran-Signature: sha256=<hex>`
- HMAC-SHA256 روی بایت‌های دقیق بدنه خام HTTP
- مقایسه MAC با تابع constant-time
- حداقل طول secret برابر 32 کاراکتر

امضای فعلی روی raw body است؛ این موضوع با canonical payload برای hash داخلی فرق دارد. Hash گزارش پس از parse از ترتیب ثابت فیلدها ساخته می‌شود.

### 3.3 Idempotency و D1

قبل از درج، endpoint رکوردهای دارای batch ID یا idempotency key مشابه را می‌خواند:
- یک رکورد با هر دو شناسه و payload hash یکسان و integrity معتبر => duplicate.
- برخورد یا hash متفاوت => conflict.
- گزارش جدید ابتدا با `integrity_status='received'` درج و سپس در همان D1 batch به `validated` تغییر می‌کند.
- شکست D1 batch باعث رد گزارش می‌شود؛ کامنت کد به atomic rollback اشاره دارد.

### 3.4 هویت Stream و Migration

Migration 0007 دو ستون `source_instance_id` و `measurement_epoch` را اضافه می‌کند؛ رکوردهای قدیمی مقدار `legacy` می‌گیرند.

Migration 0008 تغییر این هویت را پس از دریافت Batch ممنوع می‌کند.

اما قید فعلی همچنان `UNIQUE(lease_id, sequence_number)` است؛ نه `UNIQUE(lease_id, source_instance_id, measurement_epoch, sequence_number)`. در نتیجه sequence در سطح کل Lease یکتا است و با تغییر epoch نمی‌توان از شماره تکراری استفاده کرد. سند ingestion فعلی نیز همین محدودیت را برای MVP ثبت کرده است.

## 4. شکاف‌های قطعی نسبت به Final Watermark

### شکاف A — هیچ تولیدکننده Watermark در قرارداد provider وجود ندارد

`DataPlaneProvider` متدهای capabilities، provision، suspend، resume و revoke دارد؛ متدی برای ارسال گزارش مصرف، بستن Stream یا تولید Watermark ندارد.

وجود type گزارش و endpoint دریافت به‌تنهایی اثبات نمی‌کند که یک runtime واقعی گزارش‌ها را تولید و ارسال می‌کند.

### شکاف B — شمارنده تجمعی نهایی وجود ندارد

گزارش‌ها فقط شمارنده‌های هر Batch را دارند. هیچ پیام یا رکوردی در مسیر فعلی مجموع نهایی Upload/Download برای کل Stream را اعلام نمی‌کند.

### شکاف C — پیوستگی sequence کنترل نمی‌شود

Parser فقط معتبر بودن عدد sequence را بررسی می‌کند. D1 قید یکتایی دارد، اما در مسیر ingestion بررسی نمی‌شود که:
- sequence از مقدار مورد انتظار شروع شده باشد؛
- هیچ شماره‌ای جا نیفتاده باشد؛
- Batch بعد از بسته‌شدن Stream دریافت نشده باشد؛
- همه شماره‌ها تا یک نقطه نهایی حاضر باشند.

Sequence فعلی حتی مقدار 0 را نیز می‌پذیرد؛ قرارداد Final Watermark پیشنهادی قبلی از 1 شروع می‌کرد. این تفاوت باید صریحاً حل شود، نه اینکه در پیاده‌سازی حدس زده شود.

### شکاف D — بستن epoch و منع Batch جدید وجود ندارد

هیچ وضعیت persisted برای `finalized` شدن Stream/Epoch و هیچ شرطی وجود ندارد که پس از finalize، Batch جدید همان epoch را رد کند.

### شکاف E — هویت منبع به credential اختصاصی متصل نیست

یک binding به نام `DATA_PLANE_REPORT_HMAC_SECRET` برای endpoint وجود دارد. `sourceInstanceId` داخل payload امضاشده است، اما در مسیر فعلی credential مستقل و مجاز به‌ازای همان source instance انتخاب یا بررسی نمی‌شود.

بنابراین امضا اصالت payload را نسبت به secret مشترک ثابت می‌کند، نه اینکه منبع ادعاشده یک instance مشخص و مجاز است. هر فرستنده‌ای که secret مشترک را داشته باشد، می‌تواند از نظر رمزنگاری payload دیگری را با source ID دلخواه امضا کند.

### شکاف F — freshness و cutoff اعمال نمی‌شود

`observedAt` و `receivedAt` ثبت می‌شوند، اما ingestion فعلی grace cutoff، حداکثر تأخیر، یا شرط `observed_at <= lease.expires_at` را به‌عنوان gate مستقل Watermark بررسی نمی‌کند.

### شکاف G — تست‌های موجود، رفتار end-to-end را ثابت نمی‌کنند

تست `test/data-plane-usage-ingestion.test.ts` شکل گزارش، رد ورودی نامعتبر و HMAC روی raw body را بررسی می‌کند. این تست‌ها وجود موارد زیر را ثابت نمی‌کنند:
- درج اتمیک واقعی با D1 و Trigger؛
- برخورد هم‌زمان idempotency؛
- sequence gap و out-of-order؛
- هویت منبع و rotation کلید؛
- watermark و release؛
- retry پس از timeout مبهم.

تست provider نیز فقط validation و capability assertions را بررسی می‌کند، نه اتصال به یک provider واقعی.

## 5. رفتار فعلی Triggerهای D1 و اثر آن بر طراحی

در Migration 0001:
- `usage_batches` دارای `UNIQUE(lease_id, sequence_number)` است.
- Trigger اعتبارسنجی، گزارش را از سقف Grant و Subscription عبور نمی‌دهد.
- Trigger اعمال، `used_bytes` را افزایش می‌دهد.
- اگر Lease فعال باشد، رزرو Subscription و remaining Lease را به‌اندازه Batch کاهش می‌دهد.
- اگر Lease دیگر active نباشد، گزارش می‌تواند مصرف تاریخی را ثبت کند، اما رزرو را کم نمی‌کند.
- اگر Subscription به quota برسد، reserved_bytes آن صفر می‌شود و Leaseهای فعال دیگر revoke می‌شوند.

این رفتار آخر باید با طراحی جدید `reservation_state` و release ledger هماهنگ شود. Watermark نباید مسیر دوم و مستقل برای کم‌کردن رزرو بسازد؛ در غیر این صورت خطر double-release یا ناسازگاری reserved_bytes وجود دارد.

## 6. تصمیم معماری پیشنهادی بر اساس شواهد

### تصمیم 1 — جداسازی دو reporting mode حفظ شود

- `quota_do_final`: هر Grant یک settlement نهایی دارد؛ Watermark کل Stream برای آزادسازی این مسیر لازم نیست.
- `data_plane_stream`: Batchهای افزایشی دارد و برای اثبات کامل بودن باید Final Watermark یا معادل قطعی داشته باشد.

این دو مسیر نباید یک نوع گزارش یا یک منطق release مشترک و مبهم داشته باشند.

### تصمیم 2 — ابتدا قرارداد producer و credential طراحی شود

قبل از DDL باید مشخص شود:
- کدام runtime واقعاً شمارنده‌ها را اندازه می‌گیرد؛
- کدام جزء شماره sequence را تخصیص می‌دهد؛
- آیا اندازه‌گیری Upload/Download و Batch و Watermark از یک نقطه واحد انجام می‌شود؛
- چگونه instance مجاز به key_id و کلید اختصاصی/قابل‌چرخش متصل می‌شود؛
- چگونه پس از Watermark، تولید Batch برای همان epoch متوقف می‌شود.

### تصمیم 3 — Sequence semantics باید یکدست شود

پیشنهاد برای نسخه بعدی قرارداد:
- sequence از 1 شروع شود؛
- برای هر `lease_id + source_instance_id + measurement_epoch` پیوسته باشد؛
- قید یکتا و queryهای reconciliation دقیقاً همین scope را به‌کار ببرند؛
- legacy rows و قرارداد MVP فعلی بدون migration/compatibility plan بازتفسیر نشوند.

این پیشنهاد هنوز Migration نیست و نباید بدون بررسی اثر قید فعلی `UNIQUE(lease_id, sequence_number)` اجرا شود.

### تصمیم 4 — کلید سراسری فقط برای MVP ایزوله قابل قبول است

برای Production، credential باید به source instance مجاز متصل باشد و rotation/revocation داشته باشد. راهکار انتخابی (HMAC کلید اختصاصی یا امضای نامتقارن) باید با threat model و محدودیت runtime واقعی تعیین شود. صرفاً افزودن `key_id` به payload، بدون registry و بررسی مجوز، امنیت ایجاد نمی‌کند.

### تصمیم 5 — تا اثبات producer، release خودکار ممنوع بماند

اگر runtime نمی‌تواند watermark نهایی قابل‌اعتماد بسازد، وضعیت Stream پس از expiry باید uncertain/held بماند. زمان سپری‌شده، نبود Batch جدید یا رسیدن scheduler جای اثبات نهایی بودن شمارنده‌ها را نمی‌گیرد.

## 7. مراحل بعدی و دروازه‌های پذیرش

1. **Producer capability audit:** انتخاب runtime واقعی و اثبات اندازه‌گیری durable، جهت‌دار و sequence دار.
2. **Credential architecture:** هویت منبع، کلید اختصاصی، rotation/revocation و replay boundaries.
3. **Protocol revision:** یکسان‌سازی sequence scope و افزودن پیام finalize با شمارنده‌های تجمعی.
4. **D1 state design:** inbox، watermark state، conflict/quarantine، stream closure و reservation release ledger.
5. **Tests first:** parser/signature، source authorization، sequence continuity، watermark mismatch، out-of-order، cutoff، replay، race و atomic release.
6. **Implementation:** فقط پس از عبور کامل از دروازه‌های قبلی و بدون دست‌زدن به Cloudflare resources موجود.

## 8. مرز اجرا و وضعیت

- این ممیزی فقط خواندن کد و Migrationهای موجود است.
- هیچ کد، تست یا Migration تغییر نکرده است.
- هیچ منبع Cloudflare ساخته، ویرایش یا حذف نشده است.
- هیچ Deploy یا remote Wrangler اجرا نشده است.
- Deploy Guard بدون تغییر باقی می‌ماند.
- هیچ provider واقعی یا Data Plane live در این ممیزی راه‌اندازی یا ادعا نشده است.
