# طراحی حسابداری یکپارچه رزرو سهمیه: Data Plane Stream و Quota DO

**وضعیت: طراحی بازبینی‌پذیر — نه Migration اجرایی، نه قرارداد نهایی Producer**

این سند گام بعد از پیش‌نویس `quota-do-final-settlement-v2` است. هدف آن تعریف یک مالکیت واحد برای رزرو سهمیه است تا مسیر گزارش پیوسته Data Plane و مسیر تسویه نهایی Durable Object نتوانند یک بایت را دوبار مصرف یا آزاد کنند.

هیچ جدول، Trigger، سرویس یا منبع Cloudflare در این مرحله تغییر نمی‌کند.

## ۱. مسئله‌ای که در کد فعلی تأیید شد

در `migrations/0001_initial_schema.sql`، Trigger با نام `trg_usage_batch_validation_apply` هنگام اعتبارسنجی هر Batch:

- `used_bytes` اشتراک را افزایش می‌دهد.
- در صورت فعال بودن Lease، `reserved_bytes` را به اندازه Batch کاهش می‌دهد.
- `remaining_bytes` و `consumed_reported_bytes` همان Lease را تغییر می‌دهد.
- اگر مصرف به سقف برسد، `reserved_bytes` اشتراک را بدون محاسبه رزروهای باقی‌مانده صفر می‌کند و Leaseهای فعال دیگر را با `remaining_bytes=0` لغو می‌کند.

این رفتار برای مدل چند Lease با گزارش دیررس یا رزرو نامطمئن امن نیست؛ وضعیت حسابداری سایر Leaseها را از بین می‌برد.

در `src/services/subscription-operator-transitions.ts` نیز Suspend، مجموع `remaining_bytes` تمام Leaseهای فعال را از رزرو اشتراک کم می‌کند و سپس همه را لغو می‌کند. این منطق نمی‌تواند تفاوت «رزرو قابل آزادسازی» و «رزرو نگه‌داشته‌شده تا گزارش نهایی» را تشخیص دهد.

در `migrations/0004_subscription_transition_guards.sql`، Suspend به `reserved_bytes = 0` نیاز دارد و Reactivation، رزرو را با مجموع `remaining_bytes` Leaseهای فعال تطبیق می‌دهد. هر دو قاعده باید با مدل صریح رزرو جایگزین شوند.

همچنین `ingestDataPlaneUsageReport` در سرویس فعلی، قبل از درج، `reporting_mode`، هویت منبع/epoch و مهلت گزارش را از Lease بررسی نمی‌کند. این شروط باید در مرز تراکنش D1 نیز enforce شوند، نه فقط در کد برنامه.

## ۲. invariant مشترک

برای تمام Leaseهای نسخه جدید:

`subscriptions.reserved_bytes = SUM(quota_leases.reservation_held_bytes)`

این جمع فقط شامل Leaseهایی است که رزرو آن‌ها به‌طور صریح و قابل اثبات در مدل جدید ثبت شده است. هر Lease قدیمی با `reporting_mode IS NULL` یا `reservation_state = 'not_applicable'` از این جمع قابل استنتاج نیست.

**قاعده fail-closed برای Legacy:** هیچ backfill خودکار از `remaining_bytes` به `reservation_held_bytes` انجام نمی‌شود. پیش از هر عملیات تغییر حسابداری روی اشتراکی که Lease قدیمیِ حل‌نشده دارد، باید رکورد reconciliation دستی و قابل ممیزی ایجاد شود؛ در غیر این صورت عملیات جدیدی که به آزادسازی یا تطبیق رزرو وابسته است رد می‌شود.

برای Lease نسخه جدید:

- `reservation_state='held'`: مقدار `reservation_held_bytes > 0` و در جمع رزرو اشتراک منظور می‌شود.
- `reservation_state='released'`: مقدار `reservation_held_bytes = 0` و `reservation_released_at` ثبت شده است.
- `reservation_state='not_applicable'`: فقط برای Legacy؛ هیچ مقدار رزروی از این حالت حدس زده نمی‌شود.

هیچ مسیر عملیاتی مجاز نیست `reserved_bytes` را مستقیم صفر کند. هر تغییر باید با تغییر متناظر Lease و ثبت رویداد آزادسازی در همان تراکنش انجام شود.

## ۳. دو مسیر حسابداریِ انحصاری

هر Lease دقیقاً یک `reporting_mode` دارد. تغییر Mode پس از صدور ممنوع است.

### A. `data_plane_stream`

**صدور**
- Lease با `reservation_state='held'` و `reservation_held_bytes=granted_bytes` ساخته می‌شود.
- همان تراکنش، همین مقدار را به `subscriptions.reserved_bytes` اضافه می‌کند.
- هویت `session_id`، `source_instance_id` و `measurement_epoch` ثابت و غیرقابل تغییر است.

**هر Batch معتبر**
- فقط برای Lease با Mode برابر Stream پذیرفته می‌شود.
- هویت اشتراک، Assignment، Worker، Lease، Source Instance و Measurement Epoch باید دقیقاً با Lease برابر باشد.
- `observed_at <= expires_at` و `received_at <= reporting_cutoff_at` الزامی است.
- وضعیت گزارش باید هنوز `pending` یا `uncertain` باشد.
- `billable_bytes` باید از `reservation_held_bytes` بیشتر نباشد.
- در یک تراکنش: `used_bytes += billable_bytes`، `reserved_bytes -= billable_bytes`، `consumed_reported_bytes += billable_bytes`، `remaining_bytes -= billable_bytes` و `reservation_held_bytes -= billable_bytes`.
- بنابراین تبدیل رزرو به مصرف، مجموع `used + reserved` را تغییر نمی‌دهد.
- Batch تکراری با همان هویت و hash، duplicate است؛ همان sequence یا idempotency با payload متفاوت conflict است.

**Final Watermark**
- Watermark باید امضاشده و دارای هویت همان Lease/Session/Source/Epoch باشد.
- باید final sequence، مجموع نهایی upload/download، `observed_at` و hash را حمل کند.
- برای sequence از صفر تا final sequence هیچ شکافی مجاز نیست. جمع Batchهای پذیرفته‌شده باید دقیقاً با مجموع نهایی Watermark برابر باشد.
- برای Session بدون Batch، فقط مقدار final sequence قراردادیِ منفی یک مجاز خواهد بود؛ این قاعده باید در قرارداد Producer صریحاً تثبیت شود.
- Watermark فقط یک‌بار برای هر Lease نهایی می‌شود. تکرار دقیق duplicate و تکرار متناقض quarantine است.
- پس از اثبات کامل بودن جریان، باقیمانده `reservation_held_bytes` آزاد می‌شود، `reserved_bytes` به همان مقدار کاهش می‌یابد، رکورد append-only آزادسازی درج می‌شود و Lease به `reporting_state='finalized'` و `reservation_state='released'` می‌رود.
- Watermark مفقود یا ناقص هرگز با timeout به‌صورت خودکار معادل صفر مصرف تلقی نمی‌شود.

### B. `quota_do_final`

- صدور Grant، کل Grant را رزرو می‌کند.
- گزارش‌های میانی Stream برای این Lease ممنوع است.
- وضعیت نامطمئن، رزرو را نگه می‌دارد.
- فقط گزارش نهایی معتبر، با هویت و بازه زمانی مجاز، تسویه را انجام می‌دهد.
- در همان تراکنش: مصرف واقعی به `used_bytes` اضافه می‌شود، کل رزرو نگه‌داشته‌شده از `reserved_bytes` کم می‌شود، و مقدار استفاده‌نشده به‌عنوان release ثبت می‌شود.
- سپس `reservation_held_bytes=0`، `reservation_state='released'` و `reporting_state='finalized'` می‌شود.
- گزارش نهایی تکراری با hash برابر duplicate است؛ payload متناقض هرگز تسویه دوم ایجاد نمی‌کند.

هیچ Lease نمی‌تواند هم Batchهای Stream و هم Final Settlement از DO را ثبت کند.

## ۴. Expiry، Suspend، Revocation و گزارش دیررس

Expiry یا Suspend دسترسی و صدور مصرف جدید را متوقف می‌کند؛ اما به‌تنهایی دلیل آزادسازی رزرو نیست.

- Lease ممکن است از نظر عملیاتی `expired` یا `revoked` باشد و هم‌زمان رزرو آن هنوز `held` بماند.
- گزارش مربوط به داده‌ای که پیش از `expires_at` مشاهده شده، فقط تا `reporting_cutoff_at` و در چارچوب هویت معتبر قابل پذیرش است.
- این مهلت، تمدید دسترسی کاربر نیست؛ فقط مهلت دریافت و تطبیق گزارش است.
- پس از cutoff، گزارش جدید پذیرفته نمی‌شود و مورد حل‌نشده به quarantine/reconciliation می‌رود؛ رزرو خودکار آزاد نمی‌شود.
- آزادسازی Worker/Assignment در Failover مستقل از آزادسازی رزرو سهمیه مشتری است.
- Suspend باید Credential و مسیر سرویس را قطع کند، ولی برای Leaseهای v2، رزروهای pending/uncertain را نگه دارد تا Watermark یا Settlement نهایی شود.
- سرویس Suspend نباید `remaining_bytes` را به‌عنوان مقدار قابل آزادسازی فرض کند. باید فقط مقدار `reservation_held_bytes` با مدرک آزادسازی متناظر را تغییر دهد.

## ۵. رسیدن مصرف به سقف اشتراک

Trigger فعلی که `reserved_bytes=0` می‌گذارد و سایر Leaseها را با صفرکردن `remaining_bytes` لغو می‌کند باید حذف شود.

رفتار جایگزین:
1. Batch فقط در صورتی پذیرفته شود که رزرو همان Lease و سقف اشتراک هر دو اجازه دهند.
2. مصرف واقعی و کاهش رزرو همان Lease به‌صورت اتمیک انجام شود.
3. اگر `used_bytes` به `quota_bytes` رسید، اشتراک `exhausted` می‌شود و صدور Grant جدید ممنوع می‌شود.
4. هیچ رزرو Lease دیگری بدون Final Watermark/Settlement معتبر حذف نمی‌شود.
5. اگر پس از محاسبه دقیق، `used_bytes + reserved_bytes > quota_bytes` یا رزرو اشتراک با مجموع رزروهای اثبات‌شده ناسازگار شد، تراکنش باید rollback شود و مورد برای reconciliation ثبت شود؛ Trigger نباید اختلاف را با صفرکردن رزرو پنهان کند.

## ۶. اصلاح لازم در Guardهای Subscription

**Suspend Guard**
- شرط `NEW.reserved_bytes = 0` حذف می‌شود.
- به‌جای آن، مقدار جدید باید با مجموع رزروهای اثبات‌شده v2 برابر باشد.
- وجود Lease Legacy حل‌نشده، Suspend خودکار را تا reconciliation متوقف می‌کند؛ مگر اینکه سیاست مستقل و ممیزی‌شده‌ای برای نگهداری رزرو Legacy تصویب شود.
- وجود Leaseهای v2 با رزرو held مانع Suspend نیست؛ این رزروها حفظ می‌شوند.

**Reactivation Guard**
- `reserved_bytes` باید با مجموع `reservation_held_bytes` Leaseهای v2 برابر باشد.
- Leaseهای finalized/released در جمع وارد نمی‌شوند.
- Leaseهای Legacy حل‌نشده مانع Reactivation خودکار هستند.
- شروط Worker سالم، Assignment فعال، Credential معتبر و Capacity Reservation سالم همچنان برقرار می‌مانند.

## ۷. تغییرات لازم در لایه سرویس

1. `ingestDataPlaneUsageReport` باید Lease را از D1 بخواند یا تمام شروط هویت/Mode/Window را در Trigger enforce کند؛ بهتر است هر دو لایه دفاع داشته باشند.
2. مسیر Stream فقط `data_plane_stream` را بپذیرد و مسیر DO فقط `quota_do_final` را.
3. درج Batch و انتقال رزرو به مصرف باید در یک D1 batch اتمیک باقی بماند.
4. Suspend باید Leaseهای v2 را revoke کند، اما reservation state آن‌ها را تغییر ندهد.
5. هیچ کد سرویس نباید برای کاهش `reserved_bytes` از `remaining_bytes` استفاده کند.
6. Final Watermark به endpoint/producer مستقل، احراز اصالت، idempotency و جدول ثبت نهایی نیاز دارد؛ این Producer هنوز در مخزن موجود نیست.

## ۸. طرح جدول Final Watermark (پیشنهادی، هنوز DDL نیست)

جدول پیشنهادی `quota_stream_finalizations` با یک ردیف یکتا برای هر Lease:

- `lease_id` کلید یکتا و FK به Lease.
- `subscription_id`, `assignment_id`, `worker_id`.
- `session_id`, `source_instance_id`, `measurement_epoch`.
- `final_sequence_number` (با قرارداد صریح برای جریان خالی).
- `final_bytes_up`, `final_bytes_down`, `final_reported_bytes`.
- `observed_at`, `received_at`, `payload_hash`, `signature_key_version`.
- وضعیت دریافت/اعمال برای تفکیک دریافت از حسابداری.

قبل از اعمال Watermark باید:
- امضا و hash معتبر باشند.
- تمام identityها با Lease برابر باشند.
- observed_at در بازه مجاز و received_at قبل از cutoff باشد.
- تعداد Batchهای معتبر از sequence صفر تا final برابر final+1 باشد (یا قرارداد جریان خالی).
- مجموع upload و download با Watermark برابر باشد.
- هیچ Watermark قبلی برای Lease اعمال نشده باشد.

## ۹. تست‌های الزامی پیش از Migration اجرایی

تست‌ها باید روی دیتابیس ساخته‌شده از Migrationهای واقعی `0001..0008` اجرا شوند و سپس پیش‌نویس یکپارچه روی همان دیتابیس اعمال شود.

| سناریو | نتیجه الزامی |
|---|---|
| صدور Stream Lease | کل Grant یک‌بار به رزرو اضافه شود |
| دو Batch متوالی | مصرف و رزرو به یک اندازه جابه‌جا شوند |
| Batch با Source/Epoch اشتباه | رد و بدون تغییر حسابداری |
| Batch برای Lease با Mode=DO | رد |
| DO Settlement برای Lease با Mode=Stream | رد |
| Batch پس از expires_at | رد |
| گزارش مشاهده‌شده قبل از expiry و دریافت‌شده قبل از cutoff | در صورت هویت و رزرو معتبر قابل تسویه |
| Watermark با sequence گمشده | رد/قرنطینه؛ رزرو حفظ شود |
| Watermark با جمع متفاوت | رد/قرنطینه؛ رزرو حفظ شود |
| Watermark کامل | فقط باقیمانده رزرو یک‌بار آزاد شود |
| Watermark تکراری یکسان | duplicate، بدون تغییر دوباره |
| Watermark متناقض | conflict/quarantine |
| DO partial settlement | کل رزرو آزاد و فقط مصرف واقعی ثبت شود |
| DO uncertain | رزرو حفظ شود |
| Suspend با Lease نامطمئن v2 | دسترسی قطع؛ رزرو باقی بماند |
| Suspend با Legacy حل‌نشده | fail closed تا reconciliation |
| مصرف سقف با چند Lease | هیچ رزرو دیگری صفر یا حذف نشود |
| مصرف بیش از رزرو/سقف | rollback کامل |
| رقابت Batch و Watermark | فقط یک ترتیب اتمیک معتبر؛ بدون double count |
| eviction/retry و duplicate delivery | idempotent و بدون از دست‌رفتن رزرو |

## ۱۰. ترتیب اجرای امن

1. تثبیت قرارداد Producer و معنای final sequence / cutoff / signature.
2. نوشتن پیش‌نویس DDL یکپارچه و Triggerهای جایگزین، بدون دست‌زدن به Migrationهای قبلی.
3. تست روی زنجیره واقعی Migrationها، شامل fixtureهای Legacy و دو Mode.
4. اصلاح و تست سرویس Ingestion و Suspend.
5. بازبینی مستقل invariantها و تمام سناریوهای هم‌زمانی.
6. فقط پس از موفقیت همه تست‌ها، تبدیل draft به Migration افزایشی جدید.
7. D1 Inbox و Dispatcher بعد از تثبیت حسابداری و idempotency.

**تصمیم‌های باز:** طول grace/cutoff، رفتار مالی گزارش overage، سیاست دستی Legacy reconciliation، نسخه‌بندی کلید امضا، و قرارداد دقیق Watermark Producer. تا زمان تصمیم‌گیری این موارد، کد تولیدی و Migration اجرایی ساخته نمی‌شوند.
