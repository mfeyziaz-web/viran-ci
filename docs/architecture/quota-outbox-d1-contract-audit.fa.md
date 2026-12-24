# ممیزی قرارداد رویدادهای Quota Outbox و تطبیق با D1

**وضعیت:** ممیزی کد و طرح قرارداد؛ بدون تغییر Runtime، Migration یا منابع Cloudflare  
**شاخه بررسی‌شده:** `develop`  
**دامنه:** نگاشت `grant.issued` و `grant.settled` از SQLite-backed Durable Object به جداول D1

## 1. نتیجه اجرایی

قرارداد قبلی از نظر هویت اصلی درست جهت‌گیری کرده است: `leaseId = grantId`، هر Grant فقط یک تسویه نهایی دارد و تحویل باید at-least-once با اثر حسابداری idempotent باشد.

اما تطبیق کد واقعی یک مانع مهم را آشکار کرد: منطق فعلی D1 با معنای «یک Batch نهایی برای هر Grant» هم‌راستا نیست. Trigger فعلی هنگام تأیید Batch فقط به اندازه مصرف واقعی از `subscriptions.reserved_bytes` کم می‌کند؛ در حالی که DO در `settleByteGrant` کل مبلغ رزروشده Grant را آزاد می‌کند و فقط مصرف واقعی را به `consumed_bytes` می‌افزاید. بنابراین مانده استفاده‌نشده Grant ممکن است در D1 برای همیشه رزروشده بماند.

این اختلاف باید پیش از ساخت Dispatcher اصلاح شود. این سند قرارداد را تثبیت می‌کند و مواردی را که هنوز نیازمند تصمیم/تغییر schema هستند جدا می‌سازد؛ به معنی پیاده‌سازی نیست.

## 2. کد و schema بررسی‌شده

- `src/providers/worker-native/quota-ledger-model.ts`
- `src/providers/worker-native/quota-ledger-do.ts`
- `migrations/0001_initial_schema.sql`
- `docs/architecture/quota-outbox-d1-settlement.fa.md`

### رفتار واقعی DO

- `issueByteGrant` مقدار `grantedBytes` را به `reservedBytes` اضافه می‌کند.
- `settleByteGrant` پس از اعتبارسنجی، کل `grant.grantedBytes` را از `reservedBytes` کم می‌کند و فقط `reportedBytes` را به `consumedBytes` می‌افزاید.
- `reportedBytes = bytesUp + bytesDown` باید جمع امن و نامنفی باشد و از Grant بیشتر نشود.
- یک Grant تسویه‌شده دوباره با همان گزارش idempotent است؛ گزارش متفاوت برای همان Grant تعارض است.
- Grant نامطمئن همچنان در رزرو DO باقی می‌ماند.
- Outbox فعلی برای هر تغییر، یک snapshot عمومی نسخه 1 می‌نویسد؛ payload فعلی فاقد شناسه Grant/Session/Assignment/Worker و تفکیک Upload/Download است.
- نوع‌های فعلی `QuotaOutboxPayload` فقط نسخه‌های 0 و 1 را می‌پذیرند. رویدادهای دامنه‌ای به payload نسخه جدید و discriminated نیاز دارند.

### رفتار واقعی D1

- `quota_leases.id` کلید اصلی Lease است و ستون‌های `granted_bytes`، `consumed_reported_bytes`، `remaining_bytes`، `status`، `issued_at` و `expires_at` را دارد.
- وضعیت‌های مجاز فعلی Lease عبارت‌اند از `active`، `exhausted`، `expired` و `revoked`.
- `usage_batches` دارای `bytes_up`، `bytes_down`، `billable_bytes`، `sequence_number`، `payload_hash` و وضعیت‌های `received/validated/rejected/quarantined` است.
- قید `UNIQUE(lease_id, sequence_number)` و FKهای Assignment/Subscription/Worker، هویت Batch را به Lease و Assignment مقید می‌کنند.
- Triggerهای فعلی Batch ابتدا وضعیت `received` را اجباری می‌کنند و سپس تغییر به `validated` را اعمال حسابداری می‌کنند.
- در Trigger اعمال حسابداری، `reserved_bytes` فقط به اندازه `NEW.billable_bytes` کم می‌شود؛ همچنین `remaining_bytes` Lease فقط به اندازه مصرف کم می‌شود. این رفتار با تسویه نهایی یک‌باره Grant که مانده Grant را هم آزاد می‌کند، ناسازگار است.
- Migration فعلی هیچ جدول D1 Inbox برای رویدادهای DO ندارد.

## 3. قرارداد هویت و شناسه‌ها

این قواعد مبنای پیاده‌سازی بعدی باشند:

1. `leaseId = grantId` بدون استثنا.
2. `subscriptionId`، `assignmentId`، `workerId` و `sessionId` از رویداد صدور تا رویداد تسویه ثابت بمانند.
3. `sequence` همان sequence Grant در Session است و در `usage_batches.sequence_number` ثبت می‌شود.
4. هر Grant دقیقاً یک رویداد تسویه نهایی دارد؛ گزارش‌های تکراری همان رویداد محسوب می‌شوند.
5. `reportId` باید در رویداد تسویه ثابت بماند. برای جلوگیری از برخورد شناسه‌ها میان Subscriptionها، کلیدهای D1 باید namespace داشته باشند.
6. `eventId` عددی Outbox فقط در محدوده همان DO یکتا است؛ به‌تنهایی کلید سراسری نیست. کلید Inbox باید دست‌کم شامل namespace پایدار Ledger/Subscription و eventId باشد، مانند `quota:<subscriptionId>:<eventId>`؛ اگر امکان چند Ledger برای یک Subscription وجود داشته باشد، شناسه پایدار Ledger نیز الزامی است.
7. کلید idempotency صدور Grant و کلید idempotency Batch دو فضای نام مستقل دارند.
8. شناسه‌های تاریخی Assignment و Worker در گزارش دیررس حفظ می‌شوند؛ گزارش قدیمی نباید به Assignment جدید failover منتقل شود.

## 4. شکل پیشنهادی رویدادهای نسخه جدید

رویدادهای نسخه جدید باید به‌جای snapshot عمومی، payload نوع‌دار داشته باشند. `eventId` از ردیف Outbox و `eventType` از نوع رویداد خوانده می‌شود؛ payload باید `schemaVersion` و `subscriptionId` را نیز داشته باشد.

### `quota.grant.issued`

فیلدهای الزامی:

- `schemaVersion`
- `subscriptionId`
- `sessionId`
- `assignmentId`
- `workerId`
- `grantId` و `leaseId` (باید برابر باشند)
- `sequence`
- `requestedBytes`
- `grantedBytes`
- `sourceInstanceId` و `measurementEpoch`
- `issuedAtMs`
- `expiresAtMs`

**نیاز کد:** مدل فعلی `ByteGrant` زمان صدور و انقضای Grant را ذخیره نمی‌کند. برای تولید payload پایدار، این زمان‌ها باید هنگام صدور در state Grant ذخیره شوند؛ Dispatcher نباید timestamp را هنگام retry با `Date.now()` دوباره تولید کند. `expiresAtMs` باید با سیاست انقضای Lease سازگار باشد و از انقضای Subscription عبور نکند.

### `quota.grant.settled`

فیلدهای الزامی:

- همه شناسه‌های مرجع رویداد صدور
- `reportId`
- `bytesUp`
- `bytesDown`
- `reportedBytes`
- `observedAtMs`
- `settledAtMs`

اعتبارسنجی سمت DO: شمارنده‌ها اعداد صحیح امن و نامنفی باشند؛ جمع آن‌ها safe integer باشد؛ `reportedBytes = bytesUp + bytesDown` و از `grantedBytes` بیشتر نباشد. زمان تسویه باید هنگام commit شدن transition در state پایدار ثبت شود، نه هنگام هر بار تحویل.

### رویدادهای وضعیت

- `quota.grant.uncertain`: وضعیت نامطمئن را ثبت می‌کند؛ به‌هیچ‌وجه مجوز آزادسازی رزرو نیست.
- `quota.ledger.revoked`: رویداد لغو Ledger است؛ معنای آن نسبت به وضعیت تجاری Subscription باید دقیقاً تعریف شود و نباید باعث حذف امکان ثبت گزارش دیررس شود.

## 5. رفتار تراکنشی D1 موردنیاز

### صدور Grant

در یک تراکنش اتمیک:

1. Inbox event با کلید idempotency و hash canonical ثبت/بررسی شود.
2. اگر همان کلید و همان hash قبلاً ثبت شده، نتیجه `duplicate` برگردد و هیچ تغییری در حسابداری ایجاد نشود.
3. اگر همان کلید با hash متفاوت یا هویت ناسازگار رسید، conflict پایدار ثبت شود؛ هیچ Lease یا رزروی تغییر نکند.
4. Lease با `id = grantId`، `granted_bytes = remaining_bytes = grantedBytes` و هویت کامل Subscription/Assignment/Worker ایجاد شود.
5. `subscriptions.reserved_bytes` به اندازه Grant افزایش یابد؛ فقط اگر Subscription مجاز به تخصیص است و سقف `used + reserved + grant` نقض نمی‌شود.
6. ثبت Inbox و ایجاد Lease و افزایش رزرو باید در یک تراکنش باشند.

### تسویه نهایی Grant

در یک تراکنش اتمیک:

1. Inbox و hash canonical بررسی شوند.
2. وجود Lease و تطابق Subscription، Assignment، Worker، sequence و Grant بررسی شود.
3. وجود Grant و وضعیت آن کنترل شود؛ یک Grant نمی‌تواند با چند Batch نهایی تسویه شود.
4. یک Batch با وضعیت اولیه `received` درج و سپس در همان تراکنش به `validated` منتقل شود تا Triggerهای اعتبارسنجی اجرا شوند.
5. مصرف واقعی `reportedBytes` فقط یک بار به `subscriptions.used_bytes` افزوده شود.
6. **کل مانده رزرو Lease پیش از تسویه** آزاد شود، نه فقط مقدار مصرف‌شده. در حالت معمول، این مقدار `remaining_bytes` قبل از ثبت Batch است.
7. Lease پس از تسویه نهایی باید `remaining_bytes = 0` و `closed_at` داشته باشد و وضعیت نهایی مشخص و قابل ممیزی بگیرد.
8. اگر Subscription در زمان رسیدن گزارش منقضی یا لغو شده باشد، مصرف تاریخی معتبر همچنان ثبت شود؛ ولی رزرو قبلاً آزادشده دوباره منفی یا دوباره آزاد نشود.
9. هر شکست قبل از commit باید هم Inbox و هم Batch و هم projectionهای حسابداری را rollback کند.

## 6. موانع schema که قبل از Dispatcher باید حل شوند

1. **آزادسازی مانده رزرو:** Trigger فعلی فقط `billable_bytes` را از رزرو کم می‌کند. باید با معنای تسویه نهایی هماهنگ شود و تست صریح Grant با مصرف کمتر از Grant داشته باشد.
2. **وضعیت نهایی Lease:** وضعیت‌های فعلی D1 معنای صریح `settled` ندارند. انتخاب وضعیت موجود بدون ابهام کافی نیست؛ افزودن وضعیت نهایی جدید یا طراحی معادل باید با migration سازگار بررسی شود.
3. **Grant نامطمئن:** وضعیت `uncertain` در DO وجود دارد اما در CHECK فعلی D1 برای Lease وجود ندارد. این وضعیت نباید به‌اشتباه active یا released تلقی شود.
4. **گزارش دیررس بعد از انقضا/لغو:** باید مشخص شود رزرو Lease در زمان انقضا/لغو کجا و چگونه حفظ یا آزاد می‌شود. Settlement دیررس نباید باعث کم‌کردن دوباره رزرو یا از دست رفتن مصرف واقعی شود.
5. **زمان‌های Grant:** مدل فعلی زمان صدور/انقضای Grant را ذخیره نمی‌کند، در حالی که D1 به `issued_at` و `expires_at` نیاز دارد.
6. **منشأ اندازه‌گیری:** `sourceInstanceId` و `measurementEpoch` در payload DO وجود دارند، اما ستون مستقلی در `quota_leases` یا `usage_batches` فعلی ندارند. باید در Inbox immutable نگهداری شوند یا schema حسابداری برای آن‌ها توسعه یابد.
7. **Inbox و قرنطینه:** هیچ D1 Inbox برای Outbox DO وجود ندارد. schema باید event key، event type، canonical hash، payload/version، status، timestamps و اطلاعات conflict را با قیدهای عدم‌تغییر هویت ثبت کند.
8. **Snapshotهای قدیمی:** نسخه‌های 0 و 1 فقط برای audit باقی می‌مانند؛ نباید به رویدادهای issued/settled تبدیل یا به‌صورت خودکار ACK شوند.

## 7. ترتیب تحویل و ACK

- Dispatcher فقط قدیمی‌ترین رویداد pending را برای هر Ledger پردازش کند.
- تا وقتی نتیجه رویداد قبلی قطعی نشده، به رویداد بعدی همان Ledger نرود.
- فقط پاسخ قطعی D1 با نتیجه `accepted` یا `duplicate` اجازه `markOutboxDelivered` می‌دهد.
- timeout، خطای شبکه، پاسخ مبهم، conflict یا validation failure به معنی ACK نیست.
- اگر D1 commit شود و ACK در DO شکست بخورد، retry باید از Inbox به‌عنوان duplicate تشخیص داده شود.
- رویداد conflict باید برای Admin قابل مشاهده و هشدارپذیر باشد؛ حذف خاموش یا ACK ممنوع است.

## 8. تست‌های پذیرش لازم

1. صدور Grant و افزایش رزرو دقیقاً یک بار؛ retry یکسان بدون افزایش دوم.
2. همان event key با hash متفاوت: conflict بدون اثر حسابداری.
3. تسویه Grant با مصرف کمتر از Grant: مصرف واقعی ثبت و تمام مانده رزرو آزاد شود.
4. تسویه با مصرف برابر Grant: رزرو صفر و مصرف صحیح.
5. Upload/Download جدا و جمع دقیق.
6. گزارش دیررس برای Lease منقضی‌شده و لغوشده: ثبت مصرف تاریخی بدون آزادسازی دوباره رزرو.
7. Grant نامطمئن: رزرو حفظ شود و تسویه معتبر دیررس قابل ثبت باشد.
8. commit موفق D1 و شکست ACK در DO: retry duplicate و سپس ACK.
9. دو Dispatcher هم‌زمان: یک اثر حسابداری.
10. ترتیب رویدادها: عدم عبور از event قدیمی pending/failed.
11. تعارض Assignment/Worker/Subscription/Lease: بدون اثر حسابداری و با قرنطینه.
12. restart/eviction DO و replay کامل Outbox بدون گم‌شدن یا دوباره‌شماری.
13. مهاجرت schema روی fixture قدیمی و تازه، بدون حذف داده یا تغییر وضعیت ناخواسته.

## 9. محدوده این مرحله

- این مرحله فقط ممیزی و تثبیت قرارداد است.
- هیچ Runtime code، migration، binding، secret، Worker، D1، Durable Object یا منبع Cloudflare تغییر نکرده است.
- Dispatcher هنوز وجود ندارد.
- تا رفع موانع بخش 6 و قبولی تست‌های بخش 8، Gate تحویل DO→D1 باز نمی‌شود.
- WireGuard و UDP خارج از این مرحله باقی می‌مانند.
