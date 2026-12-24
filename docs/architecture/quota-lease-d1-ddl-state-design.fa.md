# طرح DDL و چرخه عمر Lease برای تسویه داخلی Quota DO

**وضعیت:** طرح معماری برای بازبینی؛ Migration اجرایی نیست و هنوز روی D1 اجرا نشده است.  
**مبنای بررسی:** Migrationهای فعلی `0001` و `0007` و `0008`، قرارداد تسویه و قرارداد رویداد داخلی.

## 1. یافته‌های قطعی از Schema فعلی

1. `subscriptions.used_bytes` و `reserved_bytes` هر دو سقف عدد صحیح امن دارند؛ `used_bytes` نمی‌تواند از `quota_bytes` عبور کند.
2. `quota_leases` وضعیت عملیاتی `active/exhausted/expired/revoked` دارد، اما وضعیت حسابداری رزرو را جداگانه ثبت نمی‌کند.
3. `quota_leases` در حال حاضر `session_id`، `source_instance_id` و `measurement_epoch` ندارد؛ پس D1 نمی‌تواند هویت کامل گزارش دیررس را فقط از Lease تطبیق دهد.
4. `usage_batches` برای جریان گزارش Data Plane ساخته شده و کلید یکتای `UNIQUE(lease_id, sequence_number)` دارد.
5. Trigger فعلی Usage Batch مصرف را به `used_bytes` اضافه می‌کند و برای Lease فعال به اندازه مصرف از رزرو کم می‌کند؛ تسویه نهایی DO باید کل مانده رزرو Grant را نیز آزاد کند.
6. هنگام Exhaust شدن Subscription، Trigger فعلی رزرو Subscription را صفر می‌کند و Leaseهای فعال دیگر را revoke می‌کند. مسیر DO باید با این رفتار هم‌زمانی و اثرهای قبلی سازگار شود؛ نباید آزادسازی تکراری انجام دهد.
7. مسیر فعلی Data Plane، شناسه‌های Stream را در Usage Batch ذخیره می‌کند؛ اما این به معنی ثبت مالکیت و حالت گزارش‌دهی در خود Lease نیست.

## 2. مدل داده پیشنهادی

### 2.1 تکمیل هویت Lease

افزودن ستون‌های nullable و immutable به `quota_leases`:

- `session_id`
- `source_instance_id`
- `measurement_epoch`
- `reporting_mode` با مقادیر `data_plane_stream` و `quota_do_final`

این ستون‌ها برای ردیف‌های تازه اجباری خواهند بود. برای Leaseهای قدیمی مقدار NULL باقی می‌ماند و این ردیف‌ها تا زمان reconciliation از Dispatch خودکار مستثنا می‌شوند. مقدار قدیمی هرگز با حدس یا از روی Assignment فعلی پر نشود.

**قاعده مالکیت:** هر Lease فقط یک reporting_mode دارد. endpoint Data Plane فقط Leaseهای `data_plane_stream` را می‌پذیرد و Inbox داخلی فقط Leaseهای `quota_do_final` را. NULL یا مقدار ناشناخته یعنی هیچ‌کدام مجاز نیستند.

### 2.2 وضعیت حسابداری رزرو

وضعیت عملیاتی Lease از وضعیت حسابداری رزرو جدا باشد. افزودن فیلد:

`reservation_state`:
- `held`: مبلغ Grant هنوز در reserved_bytes محاسبه می‌شود.
- `released`: تمام رزرو این Lease قبلاً آزاد شده است.
- `not_applicable`: فقط برای رکوردهای legacy که وضعیت آن‌ها قابل اثبات نیست.

قواعد:
- Lease تازه صادرشده با `held` ایجاد می‌شود.
- تسویه نهایی Grant، چه مصرف کامل و چه جزئی، رزرو کامل Grant را دقیقاً یک‌بار آزاد می‌کند و state را به `released` می‌برد.
- Expiry/Failover/Revocation فقط با transition قطعی و دارای event identity رزرو را آزاد می‌کند.
- `not_applicable` اجازه کاهش reserved_bytes یا تسویه خودکار نمی‌دهد.
- هر تغییر `held → released` باید همراه با ثبت زمان و علت در رکورد رویداد/تسویه باشد.

این state از استنتاج نادرست علت آزادسازی از روی `remaining_bytes = 0` جلوگیری می‌کند.

### 2.3 Inbox رویداد DO

جدول مستقل `quota_event_inbox`:

| ستون | نقش |
|---|---|
| `id` | کلید اصلی داخلی |
| `ledger_id`, `event_id` | هویت رویداد در محدوده Ledger |
| `event_type`, `schema_version` | نوع و نسخه قرارداد |
| `subscription_id` | مرجع اشتراک |
| `idempotency_key` | کلید یکتا و namespaced |
| `payload_hash` | SHA-256 از canonical envelope |
| `payload_json` | payload اصلی برای ممیزی |
| `status` | `applied` یا `quarantined` |
| `received_at`, `processed_at` | زمان دریافت و اعمال |
| `rejection_code` | کد خطای امن |

Unique constraints پیشنهادی:
- `UNIQUE(ledger_id, event_id)`
- `UNIQUE(idempotency_key)`

جدول `quota_event_conflicts` شواهد key/hash متعارض را نگه می‌دارد. رکورد اصلی Inbox overwrite نمی‌شود. Conflict باید در یک عملیات مستقل قابل ثبت باشد، چون batch اصلی ممکن است rollback شود.

### 2.4 رکورد تسویه نهایی Grant

جدول مستقل `quota_grant_settlements`:

- `grant_id` به‌عنوان PK و FK به `quota_leases(id)`؛ طبق تصمیم مصوب grantId = leaseId.
- `subscription_id`, `assignment_id`, `worker_id`.
- `session_id`, `source_instance_id`, `measurement_epoch`.
- `report_id` یکتا.
- `bytes_up`, `bytes_down`, `reported_bytes`.
- `observed_at`, `settled_at`, `received_at`.
- `payload_hash` و `idempotency_key` یکتا.

قیدها:
- `reported_bytes = bytes_up + bytes_down`.
- هر Grant حداکثر یک settlement نهایی دارد.
- تمام identity fields باید با Lease تطبیق داشته باشند.
- settlement نهایی Grant برای Lease با reporting_mode مخالف رد شود.

### 2.5 Ledger آزادسازی رزرو

برای اینکه هر آزادسازی قابل ردیابی و غیرقابل‌تکرار باشد، جدول `quota_reservation_releases` مستقل پیشنهاد می‌شود:

- `id`
- `lease_id`
- `subscription_id`
- `released_bytes`
- `reason`: `grant_settled`, `lease_expired`, `assignment_failed`, `subscription_exhausted`, `revoked`
- `source_event_key` یکتا
- `created_at`

قید `UNIQUE(lease_id)` برای یک آزادسازی کامل، در صورتی اعمال شود که سیاست نهایی تأیید کند Lease فقط یک بار و به‌صورت کامل آزاد می‌شود. اگر release جزئی مجاز شود، یکتایی باید بر اساس event key باشد و مجموع releaseها با Grant کنترل شود.

## 3. چرخه عمر پیشنهادی Lease

| رویداد | وضعیت عملیاتی | reservation_state | اثر رزرو |
|---|---|---|---|
| issued | active | held | افزایش به اندازه grantedBytes |
| settled کامل | exhausted | released | آزادسازی کل Grant؛ مصرف کل |
| settled جزئی | exhausted | released | آزادسازی کل Grant؛ مصرف واقعی کمتر از Grant |
| expiry قطعی | expired | released | آزادسازی مانده؛ مصرف بعدی فقط late reconciliation |
| failover قطعی | revoked/expired | released | آزادسازی مانده؛ هویت Assignment قدیمی حفظ می‌شود |
| uncertain | بدون تغییر قطعی | held | هیچ آزادسازی خودکار |
| legacy نامشخص | وضعیت فعلی حفظ | not_applicable | عدم dispatch و عدم آزادسازی خودکار |

«settled جزئی» به معنی Grant نهایی با مصرف کمتر از grantedBytes است، نه یک گزارش میانی. اگر گزارش‌های میانی لازم باشند، آن‌ها به مسیر Data Plane تعلق دارند.

## 4. حسابداری و Triggerهای پیشنهادی

### 4.1 صدور

در یک `DB.batch([...])`:
1. اعتبار Subscription و وضعیت مجاز آن بررسی شود.
2. Assignment و Worker با هم تطبیق داده شوند.
3. reporting_mode و هویت Stream ثبت شوند.
4. رویداد Inbox ثبت شود.
5. Lease ساخته شود.
6. `subscriptions.reserved_bytes += grantedBytes`.

همه مراحل باید در صورت شکست یک مرحله rollback شوند. صدور Grant نباید Subscription را از سقف عبور دهد:
`used_bytes + reserved_bytes + granted_bytes <= quota_bytes`.

### 4.2 تسویه نهایی عادی

در یک batch:
1. Inbox و hash/idempotency بررسی شود.
2. Lease با تمام identity fields تطبیق داده شود.
3. settlement row درج شود.
4. اگر reservation_state برابر held است، `reserved_bytes -= granted_bytes` و state به released برود.
5. `used_bytes += reported_bytes`.
6. Lease عملیاتی بسته و remaining_bytes صفر شود.
7. Inbox به applied برسد.

اگر state قبلاً released باشد، نباید رزرو دوباره کم شود. در مسیر عادی، این وضعیت فقط وقتی معتبر است که settlement قبلاً ثبت شده و درخواست تکراری همان key/hash باشد؛ در غیر این صورت conflict/quarantine.

### 4.3 گزارش دیررس پس از آزادسازی

برای late report، settlement عادی یا مسیر جداگانه باید بتواند:
- هویت تاریخی Lease را دقیقاً بررسی کند.
- مصرف واقعی را به همان Subscription نسبت دهد.
- reserved_bytes را دست نزند.
- Lease یا Assignment جدید ایجاد نکند.
- ثبت را با شناسه گزارش و idempotency مستقل انجام دهد.

**محدودیت مهم فعلی:** `subscriptions.used_bytes <= quota_bytes` اجازه ثبت مستقیم overage را نمی‌دهد. تا وقتی تصمیم محصول درباره مصرف واقعی بیش از quota مشخص نشده، گزارش late که از سقف Subscription عبور می‌کند باید quarantine شود و اثر حسابداری نگیرد؛ خاموش حذف نشود. برای ثبت overage واقعی در آینده، باید مدل بدهی/overage یا دفتر adjustment جداگانه طراحی شود؛ نباید CHECK سقف مصرف حذف شود یا used_bytes از سقف عبور کند.

### 4.4 پایان Subscription

وقتی Subscription exhausted/expired/suspended می‌شود:
- صدور Grant جدید ممنوع است.
- هر Lease فعال باید از طریق رویداد قطعی و ثبت release تعیین تکلیف شود.
- اگر Trigger موجود تمام reserved_bytes را صفر می‌کند، مسیر جدید باید با آن اتمیک و بدون آزادسازی تکراری باشد.
- گزارش دیررس Lease تاریخی می‌تواند فقط در سقف مجاز و پس از identity validation ثبت شود؛ هیچ رزروی را تغییر نمی‌دهد.
- پایان زمان به معنی مصرف صفر نیست؛ رزروهای نامعلوم تا reconciliation حفظ می‌شوند مگر سیاست انقضای قطعی و مرجع زمان آن مشخص شده باشد.

## 5. قیود و تست‌های لازم برای طرح

1. Lease با reporting_mode نامعتبر یا NULL dispatch نشود.
2. یک Lease فقط در یک مسیر گزارش‌دهی مصرف بپذیرد.
3. Grant issue، رزرو و Inbox اتمیک باشند.
4. issue retry همان key/hash رزرو دوم نسازد.
5. issue key/hash متفاوت conflict شود.
6. settlement کامل/جزئی رزرو را دقیقاً یک بار آزاد کند.
7. settlement تکراری مصرف یا release دوم نسازد.
8. release ناشی از failover/expiry و late report با هم رزرو را دوباره کم نکنند.
9. late report با هویت Worker/Assignment قدیمی به Lease همان دوره متصل بماند.
10. late report بالاتر از سقف فعلی quarantine شود؛ داده خام و دلیل حفظ شوند.
11. Subscription exhaustion هم‌زمان با چند Lease فعال هیچ reserved_bytes منفی یا آزادسازی تکراری نسازد.
12. uncertain هیچ رزروی را آزاد نکند.
13. Legacy lease بدون هویت یا reporting_mode به‌صورت خودکار dispatch نشود.
14. شکست هر statement در batch هیچ اثر جزئی بر Inbox، Lease، settlement یا Subscription باقی نگذارد.
15. دو Dispatcher هم‌زمان برای یک Ledger فقط یک اثر حسابداری تولید کنند.

## 6. تصمیم‌هایی که هنوز نیازمند تأیید محصول هستند

1. **مصرف دیررس بالاتر از سقف:** پیشنهاد فعلی quarantine و ثبت بدون اثر حسابداری است تا مدل overage/debt تصویب شود.
2. **انقضای زمانی Lease:** آیا آزادسازی رزرو دقیقاً در expiresAt انجام می‌شود یا پس از grace/reconciliation window؟ تا وقتی مرجع معتبر گزارش و مهلت late-report تعیین نشده، آزادسازی خودکار در زمان صرف نباید فعال شود.
3. **گزارش میانی در مدل DO:** طرح حاضر Grant DO را فقط یک settlement نهایی می‌داند. اگر گزارش‌های افزایشی لازم است، باید فقط در reporting_mode مربوط به Data Plane تعریف شوند.

## 7. مرز اجرا

این سند صرفاً طرح DDL و state machine است:
- هیچ Migration SQL ایجاد یا اعمال نشده است.
- هیچ Trigger یا کد اجرایی تغییر نکرده است.
- هیچ Worker، D1، DO، KV، R2، Secret، Binding یا Route ایجاد/تغییر/حذف نشده است.
- هیچ Deploy یا remote Wrangler اجرا نشده است.
- Deploy Guard و جداسازی محیط محلی حفظ می‌شوند.
- WireGuard خارج از این مرحله است.
