# قرارداد اجرایی رویدادهای Quota DO به D1

**وضعیت:** پیش‌نویس طراحی پس از ممیزی؛ هنوز تصمیم اجرایی نهایی یا Migration نیست.  
**دامنه:** فقط قرارداد داخلی Durable Object → D1. هیچ Dispatcher یا مسیر Cloudflare عملیاتی در این مرحله ساخته نمی‌شود.

## 1. تصمیم معماری پیشنهادی

دو مسیر مصرف باید از هم جدا بمانند:

1. **Data Plane → D1:** گزارش‌های خام و امضاشده Worker از مسیر فعلی `POST /internal/data-plane/usage` وارد `usage_batches` می‌شوند. این مسیر برای گزارش‌های stream/sequence طراحی شده و HMAC آن بخشی از مرز اعتماد است.
2. **Quota DO → D1:** رویدادهای قطعی و دامنه‌ای DO از مصرف‌کننده داخلی مستقل وارد می‌شوند. این مسیر نباید endpoint عمومی Data Plane را صدا بزند، امضای آن را جعل کند یا در جدول `usage_batches` به‌عنوان گزارش Worker جا زده شود.

**پیشنهاد:** برای مسیر دوم، Inbox و جدول تسویه Grant مستقل ساخته شود؛ جدول `usage_batches` و Triggerهای آن فقط مالک مسیر Data Plane باقی بمانند.

دلیل: هر Grant در مدل DO دقیقاً یک Lease و دقیقاً یک گزارش تسویه نهایی دارد، درحالی‌که `usage_batches` مدل stream با sequence و امکان چند Batch برای یک Lease را دارد. استفاده مشترک، خطر تداخل مالکیت و دوباره‌حساب‌شدن مصرف را ایجاد می‌کند.

## 2. هویت پایدار رویداد

Envelope نسخه‌دار پیشنهادی:

- `schemaVersion`: نسخه قرارداد payload.
- `ledgerId`: شناسه پایدار همان Quota Ledger/DO؛ نباید با `sourceInstanceId` مربوط به Data Plane اشتباه شود.
- `eventId`: شناسه افزایشی Outbox در محدوده همان Ledger.
- `eventType`: یکی از نوع‌های دامنه‌ای تعریف‌شده.
- `subscriptionId`.
- `occurredAt`.
- `payload`: داده اختصاصی رویداد.

کلید idempotency پیشنهادی:
`quota-ledger:<ledgerId>:event:<eventId>`

`eventId` به‌تنهایی کلید سراسری نیست. `ledgerId` باید در زمان ایجاد Ledger ثابت باشد و در retry یا restart تغییر نکند. هویت Grant نیز مستقل و پایدار است؛ طبق تصمیم قبلی `leaseId = grantId`.

## 3. رویدادهای دامنه‌ای

### 3.1 `quota.grant.issued`

Payload لازم:

- `subscriptionId`
- `assignmentId`
- `workerId`
- `sessionId`
- `sourceInstanceId`
- `measurementEpoch`
- `grantId` و `leaseId` (باید برابر باشند)
- `sequence`
- `requestedBytes`
- `grantedBytes`
- `issuedAt`
- `expiresAt`

اثر D1 باید اتمیک باشد:

1. اعتبار Subscription و Assignment و تطبیق Worker با Assignment بررسی شود.
2. هویت رویداد در Inbox ثبت شود.
3. Lease با `id = grantId` ساخته شود.
4. `subscriptions.reserved_bytes` دقیقاً به‌اندازه `grantedBytes` افزایش یابد.
5. نتیجه فقط پس از موفقیت کامل همه مراحل `accepted` باشد.

Retry همان رویداد نباید Lease یا رزرو جدید بسازد.

### 3.2 `quota.grant.settled`

Payload لازم:

- تمام هویت‌های رویداد صدور برای تطبیق دقیق.
- `grantId` و `leaseId`.
- `reportId`.
- `bytesUp` و `bytesDown`.
- `reportedBytes` که باید برابر مجموع امن دو مقدار باشد.
- `observedAt` و `settledAt`.

اعتبارسنجی DO و D1 باید هر دو بررسی کنند که شمارنده‌ها عدد صحیح امن و نامنفی باشند، جمع overflow نکند و مصرف از Grant بیشتر نشود.

اثر D1 برای Lease فعال و هنوز آزاد‌نشده:

- `subscriptions.used_bytes += reportedBytes`
- کل رزرو Grant از `subscriptions.reserved_bytes` خارج شود، نه فقط مقدار مصرف‌شده؛ چون بخش مصرف‌نشده نیز در همین تسویه نهایی آزاد می‌شود.
- Lease به حالت نهایی تسویه برود و `remaining_bytes = 0` شود.
- یک رکورد نهایی با `UNIQUE(lease_id)` و `UNIQUE(report_id)` ثبت شود.

**نکته حسابداری مهم:** در مسیر داخلی نباید Trigger فعلی `usage_batches` ابتدا رزرو را به‌اندازه مصرف کم کند و سپس منطق تسویه دوباره کل Grant را آزاد کند. به همین دلیل جدول تسویه مستقل پیشنهاد شده است.

### 3.3 گزارش دیررس پس از Failover یا آزادسازی رزرو

اگر Assignment/Lease قبلاً terminal شده و رزرو آن آزاد شده باشد:

- مصرف واقعی دیررس همچنان به `used_bytes` همان Subscription اضافه شود.
- هیچ رزروی دوباره ساخته نشود و هیچ مقدار رزروشده‌ای برای همان Lease دوباره کم نشود.
- تطبیق کامل Subscription، Assignment، Worker، Grant/Lease، source instance و measurement epoch الزامی است.
- رویداد هرگز به Assignment جدید نسبت داده نشود.
- اگر جمع مصرف از سقف Subscription عبور کند، رویداد باید به مسیر conflict/quarantine برود؛ نه اینکه مصرف بی‌صدا حذف یا به اشتراک دیگری منتقل شود.

برای تشخیص قطعی «رزرو قبلاً آزاد شده»، D1 باید وضعیت/اثر آزادسازی Lease را به‌صورت صریح و قابل‌ممیزی نگه دارد؛ صرفاً از روی `remaining_bytes = 0` نباید علت آزادسازی حدس زده شود.

### 3.4 `quota.grant.uncertain` و `quota.ledger.revoked`

- `uncertain` به معنی مصرف صفر یا اجازه آزادسازی رزرو نیست.
- رزرو تا reconciliation معتبر حفظ می‌شود، مگر اینکه یک transition قطعی و مستقل آن را آزاد کرده باشد.
- لغو Ledger باید رویداد قابل ممیزی تولید کند و Leaseها را طبق سیاست وضعیت اشتراک/Assignment تعیین تکلیف کند.
- این دو رویداد نباید به‌صورت خودکار معادل `settled` تفسیر شوند.

## 4. Inbox و Conflict Log پیشنهادی

دو جدول مفهومی مستقل:

### `quota_event_inbox`

حداقل ستون‌ها:

- شناسه رکورد.
- `ledger_id`، `event_id`، `event_type`، `schema_version`.
- `idempotency_key` یکتا.
- `payload_hash` از JSON canonical نسخه‌دار.
- `payload_json`.
- `status`: حداقل `applied` یا `quarantined`.
- `received_at` و `processed_at`.
- `rejection_code` امن و غیرحساس.

### `quota_event_conflicts`

برای حفظ شواهد برخورد کلید:

- کلید رویداد مورد تعارض.
- Hash و payload ورودی جدید.
- Hash رکورد اصلی، در صورت وجود.
- علت تعارض و زمان ثبت.

قواعد:

- همان key و همان hash با وضعیت applied → `duplicate`.
- همان key و hash متفاوت → conflict؛ رکورد اصلی overwrite نشود و ورودی جدید در Conflict Log ثبت شود.
- ناسازگاری هویت Lease/Grant یا ترتیب رویداد → quarantine پایدار؛ ACK نشود.
- درج Inbox و اثرهای حسابداری رویداد موفق باید در یک `DB.batch([...])` اتمیک باشند.
- برای پاسخ conflict، ثبت شواهد باید در تراکنش مستقل و کنترل‌شده انجام شود؛ نباید با rollback تراکنش اصلی، مدرک تعارض هم از بین برود.

## 5. ترتیب، ACK و شکست

- Dispatcher فقط قدیمی‌ترین رویداد pending هر Ledger را پردازش کند.
- رویداد بعدی همان Ledger تا تعیین تکلیف رویداد قبلی جلو نرود.
- پاسخ‌های قابل ACK فقط `accepted` و `duplicate` هستند.
- `timeout`، خطای D1، پاسخ مبهم، conflict و quarantine به معنی عدم ACK هستند.
- اگر D1 commit شود و ACK در DO شکست بخورد، retry همان key/hash باید duplicate برگرداند و سپس ACK شود.
- برای چند Ledger، ترتیب سراسری لازم نیست؛ ترتیب هر Ledger باید حفظ شود.
- dead-letter کردن نباید به معنی حذف یا ACK موفق باشد؛ رویداد نیازمند مشاهده و رسیدگی Admin باقی می‌ماند.

## 6. مالکیت گزارش و جلوگیری از دوباره‌شماری

Schema فعلی `usage_batches` دارای `UNIQUE(lease_id, sequence_number)` است و endpoint فعلی می‌تواند Batchهای stream را ثبت کند. قرارداد DO نیز برای هر Grant فقط یک settlement نهایی تعریف می‌کند.

پیش از Migration باید مالکیت هر Lease صریح شود؛ پیشنهاد، یک فیلد تغییرناپذیر مانند `reporting_mode` با دو مقدار مجزا است:

- `data_plane_stream`: فقط endpoint گزارش خام مجاز است.
- `quota_do_final`: فقط Inbox/settlement داخلی DO مجاز است.

هر مسیر باید در D1 مالکیت Lease را بررسی کند و مسیر دیگر را رد کند. مقدار پیش‌فرض نباید به‌صورت حدسی برای Leaseهای قدیمی انتخاب شود؛ ردیف legacy باید صریحاً علامت‌گذاری و از dispatch خودکار خارج شود.

## 7. مواردی که قبل از DDL باید نهایی شوند

1. **هویت Ledger:** منبع ساخت و تضمین یکتایی `ledgerId` در DO و D1.
2. **رزرو و آزادسازی:** تعریف صریح اینکه Lease در چه transitionی رزرو Subscription را می‌گیرد و در failover/revoke چه جدولی مرجع آزادسازی است.
3. **Late report:** سیاست سقف مصرف وقتی Subscription قبلاً exhausted/expired شده، و نحوه ثبت مصرف دیررس بدون دست‌کاری اشتراک دیگر.
4. **Lease state:** Schema فعلی `quota_leases.status` مقادیر `active/exhausted/expired/revoked` دارد و مفهوم «تسویه نهایی جزئی» را به‌تنهایی دقیق بیان نمی‌کند. پیشنهاد، افزودن فیلد مستقل settlement/reservation state است؛ نه استفاده مبهم از status موجود.
5. **زمان‌ها:** منبع معتبر `observedAt` و `settledAt` باید در API تسویه DO تعریف شود؛ زمان دریافت D1 جداگانه ثبت می‌شود.
6. **تداخل مسیرها:** تست شود یک Lease نتواند هم‌زمان در هر دو reporting mode مصرف ثبت کند.
7. **ترتیب migration:** Migration جدید فقط additive باشد مگر اینکه بازسازی جدول برای constraint ضروری شود؛ هیچ Migration اعمال‌شده‌ای ویرایش نشود.

## 8. تست‌های پذیرش اجباری پیش از Dispatcher

- صدور Grant: افزایش رزرو دقیقاً یک‌بار.
- تکرار صدور با key/hash یکسان.
- همان key با hash متفاوت و ثبت Conflict Log.
- تسویه کامل و تسویه جزئی؛ آزادسازی کل رزرو Grant دقیقاً یک‌بار.
- late report پس از آزادسازی رزرو: افزایش used بدون کاهش دوباره reserved.
- Subscription exhausted هم‌زمان با چند Lease فعال.
- Grant/Lease با Assignment یا Worker ناسازگار.
- گزارش تسویه قبل از رویداد issued.
- retry پس از D1 commit و شکست ACK.
- خطای D1 در هر مرحله و اثبات rollback کامل.
- دو Dispatcher هم‌زمان برای یک Ledger.
- دو reporting mode برای یک Lease و رد مسیر غیرمالک.
- Legacy Lease بدون reporting mode یا هویت کامل: عدم dispatch خودکار.

## 9. محدوده و ممنوعیت‌ها

- این سند صرفاً قرارداد پیشنهادی است؛ DDL، Trigger، کد Runtime یا تست جدید ایجاد نمی‌کند.
- هیچ Migration اعمال‌شده‌ای تغییر نمی‌کند.
- هیچ Worker، D1، DO، KV، R2، Secret، Binding، Route یا منبع Cloudflare ایجاد/تغییر/حذف نمی‌شود.
- هیچ Deploy یا remote Wrangler اجرا نمی‌شود.
- Deploy Guard فعال می‌ماند.
- WireGuard خارج از این مرحله است.
