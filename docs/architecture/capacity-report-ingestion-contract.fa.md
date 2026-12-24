# قرارداد دریافت و اعتبارسنجی گزارش ظرفیت در VIRAN

**تاریخ:** 2026-12-04  
**شاخه:** develop  
**وضعیت:** قرارداد مفهومی تأییدشده؛ DDL، Trigger و آزمون D1 هنوز ایجاد یا اجرا نشده‌اند.

## 1. هدف و مرز

این سند قرارداد دو جدول `capacity_report_inbox` و `capacity_observations` را تثبیت می‌کند.

- Inbox ورودی خام، شناسه تکرارناپذیری، Hash محتوا و نتیجه پردازش را نگه می‌دارد.
- Observation فقط اندازه‌گیری اعتبارسنجی‌شده و نرمال‌شده را نگه می‌دارد.
- وجود Observation به‌تنهایی به معنی مجوز تغییر شمارنده Pool نیست؛ فقط Observation با هدف `capacity_accounting` و تمام شروط حسابداری می‌تواند در همان تراکنش D1 بر Pool اثر بگذارد.
- گزارش‌های ردشده، مشکوک یا تکراری نباید شمارنده ظرفیت را تغییر دهند.

این مسیر از Usage Metering مشتری و `usage_batches` جدا است. Capacity Report ظرفیت عملیاتی زیرساخت را گزارش می‌کند؛ Usage Batch مصرف سهمیه مشتری را.

## 2. قرارداد capacity_report_inbox

فیلدهای منطقی:

| فیلد | معنا |
|---|---|
| `id` | شناسه تصادفی داخلی TEXT |
| `source` | نوع منبع گزارش‌دهنده |
| `source_instance_id` | شناسه پایدار نمونه فرستنده |
| `idempotency_key` | کلید پایدار ارسال مجدد |
| `source_event_id` | شناسه رویداد اصلی، در صورت وجود |
| `payload_hash` | Hash محتوای canonical گزارش |
| `payload_json` | محتوای خام محدودشده و بدون اسرار |
| `account_id` | Scope حساب، nullable |
| `worker_id` | Scope Worker، nullable |
| `assignment_id` | Scope Assignment، nullable |
| `capacity_pool_id` | Pool مرتبط؛ برای گزارش Telemetry می‌تواند NULL باشد |
| `observed_at` | زمان اندازه‌گیری منبع |
| `received_at` | زمان دریافت Control Plane |
| `processing_status` | وضعیت پردازش |
| `processed_at` | زمان پایان پردازش |
| `rejection_code` | کد علت رد یا قرنطینه، بدون داده حساس |

### 2.1 وضعیت‌های Inbox

- `received`: گزارش دریافت شده و هنوز پردازش نهایی نشده است.
- `recorded`: گزارش پایشی معتبر است و Observation آن ثبت شده، اما Pool counter تغییر نکرده است.
- `applied`: Observation حسابداری معتبر ثبت و اثر آن بر Pool در همان تراکنش اعمال شده است.
- `rejected`: گزارش نامعتبر یا ناسازگار است.
- `quarantined`: گزارش مشکوک است و بدون اثر حسابداری برای بررسی نگه داشته می‌شود.

پردازش نهایی، ساخت Observation و تغییر وضعیت Inbox باید در یک تراکنش D1 انجام شوند. وضعیت میانی `processing` در قرارداد پایدار لازم نیست؛ اگر پردازش Worker قطع شود، Inbox در `received` باقی می‌ماند و پردازش idempotent دوباره انجام می‌شود.

### 2.2 Idempotency و تعارض محتوا

دامنه کلید تکرار:

`UNIQUE(source, source_instance_id, idempotency_key)`

- همان کلید و همان `payload_hash`: ارسال مجدد همان گزارش است؛ گزارش اصلی و اثر قبلی حفظ می‌شوند و پاسخ قبلی تکرار می‌شود.
- همان کلید و Hash متفاوت: تعارض است؛ محتوای Inbox اصلی هرگز جایگزین نمی‌شود و هیچ اثر حسابداری جدیدی اعمال نمی‌شود.
- تلاش متعارض باید به‌صورت رویداد امنیتی/Audit جداگانه با شناسه Inbox اصلی، Hash دریافتی، زمان و منبع ثبت شود. در صورت نیاز به نگهداری متن کامل تلاش متعارض، باید جدول جداگانه conflict طراحی شود؛ این قرارداد محتوای متعارض را روی رکورد اصلی overwrite نمی‌کند.

Hash باید از نمایش canonical و محدودشده payload محاسبه شود. Hash جایگزین احراز هویت فرستنده، امضای درخواست یا اعتبارسنجی مجوز نیست.

## 3. قرارداد capacity_observations

فیلدهای منطقی:

| فیلد | معنا |
|---|---|
| `id` | شناسه تصادفی Observation |
| `inbox_id` | FK یکتا به Inbox مبدأ |
| `observation_purpose` | `capacity_accounting` یا `telemetry_only` |
| `capacity_pool_id` | Pool مرتبط؛ برای Telemetry برابر NULL |
| `account_id` | Scope حساب، nullable |
| `worker_id` | Scope Worker، nullable |
| `assignment_id` | Scope Assignment، nullable |
| `metric_type` | نوع منبع یا شاخص |
| `metric_value` | مقدار عدد صحیح |
| `unit` | واحد canonical |
| `measurement_kind` | `cumulative`، `delta` یا `gauge` |
| `measurement_epoch` | نسل مستقل اندازه‌گیری |
| `sequence_number` | ترتیب گزارش در stream مربوط |
| `source` | منبع گزارش |
| `source_instance_id` | نمونه فرستنده |
| `source_event_id` | شناسه رویداد منبع، در صورت وجود |
| `registry_version` | نسخه Resource Registry |
| `confidence_bps` | سطح اطمینان در بازه 0 تا 10000 |
| `is_estimated` | پرچم تخمینی بودن، 0 یا 1 |
| `observed_at` | زمان اندازه‌گیری |
| `received_at` | زمان دریافت |
| `created_at` | زمان ثبت Observation |

Observation پس از ایجاد immutable است. تصحیح داده با رویداد یا Observation اصلاحی جدید و ردپای ممیزی انجام می‌شود؛ UPDATE محتوای تاریخی مجاز نیست.

## 4. Scope و سازگاری Pool

هر Observation دقیقاً یکی از Scopeهای زیر را دارد:

- `account_id`
- `worker_id`
- `assignment_id`

دو Scope یا بیشتر، یا خالی بودن هر سه، نامعتبر است. این قاعده با CHECK و FKهای واقعی پیاده می‌شود.

برای `capacity_accounting`:
- `capacity_pool_id` اجباری است.
- Scope باید `assignment_id` باشد؛ گزارش سطح Worker یا Account به‌تنهایی برای آزادسازی Reservation منتسب به Assignment کافی نیست.
- Pool باید متعلق به Worker همان Assignment یا Account والد آن باشد.
- `metric_type`، `unit`، `measurement_kind` و semantics باید با Pool و Resource Registry سازگار باشند.
- منبع باید مجاز و authoritative باشد.
- Observation تخمینی یا خارج از آستانه اطمینان مصوب حق تغییر شمارنده ندارد.
- Assignment تاریخی می‌تواند برای گزارش دیررس معتبر باشد؛ وضعیت terminal آن به‌تنهایی دلیل رد گزارش نیست.

برای `telemetry_only`:
- `capacity_pool_id` باید NULL باشد.
- Scope می‌تواند Account، Worker یا Assignment باشد.
- Observation هیچ Pool counter یا Reservation Item را تغییر نمی‌دهد.

## 5. قواعد measurement_epoch و sequence_number

### 5.1 Cumulative

- هر Assignment دارای Epoch مستقل است؛ Pool و stream منبع نیز باید در دامنه مقایسه مشخص باشند.
- مقدار جدید فقط با آخرین Observation معتبر همان Assignment، Pool، منبع/stream و Epoch مقایسه می‌شود.
- مقدار cumulative جدید نباید از مقدار قبلی همان Epoch کمتر باشد.
- Sequence تکراری یا قدیمی نمی‌تواند شمارنده را تغییر دهد.
- reset شمارنده، تغییر فرستنده یا شروع مجدد شمارش بدون Epoch جدید و مجاز، قرنطینه می‌شود؛ سیستم خودسرانه Epoch جدید ایجاد نمی‌کند.
- Delta فقط از اختلاف دو مقدار معتبر متوالی همان Epoch به دست می‌آید.

### 5.2 Delta

- هر رویداد دارای `source_event_id` پایدار و یکتا در دامنه منبع/نمونه فرستنده است.
- هر رویداد دقیقاً یک‌بار اعمال می‌شود.
- گزارش Delta دیررس معتبر می‌تواند پس از گزارش جدیدتر نیز پذیرفته شود، اگر شناسه رویداد قبلاً اعمال نشده باشد.
- Sequence برای تشخیص ترتیب و ممیزی نگه داشته می‌شود؛ قدیمی بودن Sequence به‌تنهایی مجوز حذف رویداد Delta معتبر نیست.

### 5.3 Gauge

در MVP فقط Telemetry است:
- مقدار جدید جایگزین مقدار جاری قبلی می‌شود.
- به‌صورت Delta یا مصرف تجمعی جمع نمی‌شود.
- مجوز ورود به Reservation یا تغییر شمارنده Pool ندارد.

## 6. اعتبارسنجی گزارش

پیش از ساخت Observation، دست‌کم این موارد بررسی می‌شوند:

1. احراز هویت منبع و مجاز بودن آن برای metric/resource مربوط.
2. صحت ساختار، اندازه و canonicalization payload.
3. تطبیق Account، Worker و Assignment با روابط واقعی زیرساخت.
4. وجود Pool و سازگاری Scope آن، اگر گزارش برای حسابداری ظرفیت است.
5. سازگاری metric، resource_type، واحد، measurement_kind و registry_version.
6. اعتبار Epoch، Sequence و source_event_id متناسب با measurement_kind.
7. وضعیت estimated و confidence نسبت به سیاست مصوب همان منبع.
8. اعتبار observed_at، freshness و سیاست پذیرش گزارش دیررس.
9. عدد صحیح بودن مقدار، نامنفی بودن در موارد لازم و قرارگرفتن در محدوده امن عددی برنامه.

آستانه freshness، حداقل confidence و حداکثر اندازه payload عدد ثابتی در این سند ندارند؛ باید برای هر منبع پس از آزمون واقعی تعیین شوند.

گزارش نامعتبر `rejected` و گزارش دارای تعارض یا شواهد ناکافی `quarantined` می‌شود. هیچ‌یک Observation حسابداری مؤثر ایجاد نمی‌کند.

## 7. اعمال اتمیک روی Pool

ثبت Observation و اثر حسابداری آن باید در یک تراکنش D1 انجام شود:

1. دریافت Inbox و بررسی idempotency.
2. اعتبارسنجی نهایی Scope، Pool، Registry، Epoch و Sequence.
3. ساخت Observation با `inbox_id` یکتا.
4. محاسبه مقدار قابل اعمال متناسب با measurement_kind.
5. به‌روزرسانی شمارنده Pool و Reservation Item مرتبط، در صورت مجاز بودن.
6. تغییر Inbox به `applied` یا `recorded`.
7. commit تراکنش.

اگر هر مرحله شکست بخورد، هیچ Observation یا تغییر شمارنده ناقصی باقی نمی‌ماند. بررسی نهایی Sequence/version و به‌روزرسانی شمارنده باید داخل تراکنش تکرار شود تا گزارش‌های هم‌زمان نتوانند یک مبنا را دوبار مصرف کنند.

برای گزارش حسابداری که از نظر ساختاری معتبر است اما به‌دلیل stale بودن، confidence ناکافی یا عدم انتساب مجاز نیست، نباید شمارنده تغییر کند. سیاست ثبت آن به‌عنوان telemetry یا quarantine باید با Registry همان منبع سازگار باشد.

## 8. Idempotency و Indexهای Observation

قیود پایه:

- `UNIQUE(inbox_id)`: هر Inbox حداکثر یک Observation.
- یکتایی رویداد Delta بر اساس `(source, source_instance_id, source_event_id)` در صورت وجود.
- یکتایی Sequence در دامنه stream مشخص: `(source, source_instance_id, assignment_id, capacity_pool_id, measurement_epoch, sequence_number)`.
- Index روی `(processing_status, received_at)` برای Inboxهای در انتظار.
- Index روی `(assignment_id, received_at)` برای بررسی گزارش‌های دیررس.
- Index روی `(capacity_pool_id, assignment_id, observed_at)` برای تاریخچه ظرفیت.
- Index روی `(assignment_id, measurement_epoch, sequence_number)` برای بازیابی ترتیب اندازه‌گیری.

دامنه دقیق UNIQUE مربوط به Sequence باید در DDL با توجه به اینکه یک stream می‌تواند چند metric مستقل داشته باشد، کامل شود؛ در صورت نیاز `metric_type` یا شناسه stream نیز به کلید افزوده می‌شود. این نکته نباید با حدس در SQL نهایی شود.

## 9. گزارش دیررس از Assignment قدیمی

گزارش معتبر Assignment پایان‌یافته می‌تواند برای اصلاح حسابداری تاریخی پذیرفته شود، اما:
- Assignment را فعال یا احیا نمی‌کند.
- مجوز ترافیک جدید صادر نمی‌کند.
- به Assignment جدید منتقل نمی‌شود.
- فقط با Epoch و Pool تاریخی خودش تطبیق داده می‌شود.
- اگر مصرف واقعی باعث عبور Pool از operational_limit شود، مقدار واقعی حفظ، Pool بیش‌ظرفیت علامت‌گذاری و Reservation جدید مسدود می‌شود.

اگر Reservation Item قبلاً `released` شده باشد، گزارش دیررس می‌تواند حساب تاریخی آن را اصلاح کند؛ وضعیت Item به `awaiting_measurement` بازنمی‌گردد و Reservation دوباره فعال نمی‌شود. آزادسازی قبلی نباید دوباره از شمارنده کم شود. اختلاف باید از مسیر reconciliation ثبت شود.

این قرارداد مجوز منفی‌کردن شمارنده‌ها یا کاهش مصنوعی مصرف واقعی را نمی‌دهد. اگر اصلاح دیررس با مدل شمارنده فعلی سازگار نباشد، باید اختلاف/over-capacity ثبت و تخصیص جدید متوقف شود تا reconciliation انجام شود.

## 10. امنیت، نگهداری و ممیزی

- payload دارای سقف اندازه و schema نسخه‌بندی‌شده است.
- Token، کلید خصوصی، اطلاعات احراز هویت و محتوای اتصال در payload مجاز نیست.
- امضا یا اعتبارنامه منبع پیش از پذیرش بررسی می‌شود؛ payload_hash جایگزین احراز هویت نیست.
- Inbox خام و Observation تاریخی بدون سیاست نگهداری مصوب حذف خودکار نمی‌شوند.
- رخداد تعارض کلید با Hash متفاوت باید Audit شود؛ محتوای اصلی Inbox overwrite نمی‌شود.
- خطاها با کدهای کنترل‌شده ثبت می‌شوند؛ اسرار و payload حساس در log قرار نمی‌گیرند.

## 11. آزمون‌های پذیرش پیش از DDL نهایی

1. تکرار کلید و Hash یکسان هیچ اثر دومی ندارد.
2. تکرار کلید با Hash متفاوت، تعارض Audit می‌شود و اثر حسابداری ندارد.
3. هر Inbox حداکثر یک Observation دارد.
4. Scope چندگانه یا خالی رد می‌شود.
5. Worker/Account Observation نمی‌تواند Reservation منتسب به Assignment را آزاد کند.
6. Pool متعلق به Worker یا Account اشتباه رد می‌شود.
7. cumulative تکراری، قدیمی یا خارج از ترتیب شمارنده را دوباره افزایش نمی‌دهد.
8. cumulative reset بدون Epoch جدید قرنطینه می‌شود.
9. Delta دیررس و یکتا دقیقاً یک‌بار اعمال می‌شود.
10. Delta تکراری اعمال مجدد نمی‌شود.
11. Gauge در MVP فقط Telemetry می‌ماند.
12. گزارش estimated یا confidence ناکافی شمارنده را تغییر نمی‌دهد.
13. شکست تراکنش بین ساخت Observation و اعمال Pool هیچ تغییر ناقصی باقی نمی‌گذارد.
14. گزارش دیررس Assignment قدیمی حساب تاریخی را اصلاح می‌کند، اما Assignment را فعال نمی‌کند.
15. over-capacity حاصل از اصلاح دیررس ثبت و تخصیص جدید مسدود می‌شود.

## 12. وضعیت و گام بعد

- تفکیک Inbox خام از Observation معتبر تصویب شده است.
- قواعد Scope، Idempotency، Hash، Epoch/Sequence، Gauge و گزارش دیررس تثبیت شده‌اند.
- این سند قرارداد مفهومی است؛ SQL DDL، Migration، Trigger و آزمون واقعی D1 هنوز ایجاد یا اجرا نشده‌اند.
- موارد عددی freshness، confidence، payload limit و retention به آزمون و سیاست منبع وابسته‌اند.
- گام بعد: بازبینی یکپارچه ERD و قراردادهای ظرفیت، سپس طراحی DDL واقعی SQLite/D1، Triggerها و آزمون‌های هم‌زمانی و idempotency پیش از هر Migration.


## 13. تکمیل مصوب ممیزی: دامنه Epoch و Sequence

دامنه Measurement Epoch فقط Assignment نیست. برای جلوگیری از تداخل چند منبع و چند شاخص مستقل، stream اندازه‌گیری با ترکیب زیر شناسایی می‌شود:

`assignment_id + capacity_pool_id + source + source_instance_id + metric_type + stream_id`

- هر stream دارای `measurement_epoch` مستقل است.
- `stream_id` شناسه پایدار stream در منبع است؛ اگر منبع فقط یک stream برای metric داشته باشد، مقدار قراردادی ثابت و غیرمبهم استفاده می‌شود.
- مقایسه cumulative فقط در همان stream و همان Epoch انجام می‌شود.
- reset شمارنده یا تغییر نسل stream بدون اعلام/مجوز Epoch جدید قرنطینه می‌شود.
- Sequence در محدوده همان stream و Epoch یکتا است؛ Sequence یکسان در دو metric یا stream مستقل مجاز است.

قید یکتایی پیشنهادی برای Observationهای دارای Sequence:

`UNIQUE(source, source_instance_id, assignment_id, capacity_pool_id, metric_type, stream_id, measurement_epoch, sequence_number)`

در صورت nullable بودن بعضی ستون‌ها، DDL باید از کلیدهای canonical غیر NULL یا partial unique indexهای دقیق استفاده کند؛ نباید به رفتار NULL در UNIQUE اتکا کرد تا یکتایی واقعی تضمین شود.

برای Delta، کلید رویداد مستقل از Sequence است:

`UNIQUE(source, source_instance_id, source_event_id)`

این قید برای رویدادهای دارای source_event_id اعمال می‌شود. منبع Delta که شناسه رویداد پایدار تولید نمی‌کند، تا زمان تعریف کلید idempotency معادل و آزمون‌شده، مجاز به اثرگذاری حسابداری نیست.

## 14. تفکیک دفتر رویداد حسابداری از Inbox و Observation

- `capacity_report_inbox`: گزارش خام و تلاش‌های دریافتی.
- `capacity_observations`: اندازه‌گیری معتبر و نرمال‌شده.
- `capacity_accounting_events`: تغییر قطعی دفتر حسابداری Pool.

هر Observation الزاماً رویداد حسابداری نمی‌سازد؛ Telemetry-only و گزارش‌های معتبر اما غیرقابل اعمال، اثر حسابداری ندارند. برای هر اثر حسابداری، Accounting Event باید در همان تراکنش با projection شمارنده ثبت شود.

گزارش دیررس Assignment قدیمی می‌تواند Observation و رویداد اصلاحی جدید ایجاد کند، اما Assignment و Reservation را دوباره فعال نمی‌کند. رویداد اصلاحی نباید تاریخچه release را بازنویسی کند.

## 15. وضعیت

- دامنه Epoch و Sequence به سطح stream مستقل Assignment/Pool/Source/Metric گسترش یافت.
- کلید Sequence شامل metric و stream است؛ کلید Delta بر مبنای شناسه رویداد پایدار منبع است.
- تفکیک Inbox، Observation و Accounting Event تثبیت شد.
- این سند همچنان قرارداد مفهومی است؛ DDL و آزمون عملیاتی هنوز انجام نشده است.
