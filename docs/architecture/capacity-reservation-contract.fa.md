# قرارداد Capacity Reservation در VIRAN

**تاریخ:** 2026-12-04  
**شاخه:** develop  
**وضعیت:** قرارداد مفهومی تأییدشده؛ DDL و Migration اجرایی هنوز ساخته یا تست نشده‌اند.

## 1. هدف و مرز

این سند قرارداد دو جدول `capacity_reservations` و `capacity_reservation_items` را تثبیت می‌کند. هر رزرو دقیقاً به یک `worker_assignment` تعلق دارد و می‌تواند چند Pool قابل رزرو را دربرگیرد.

`capacity_reservations` ظرف عملیات رزرو است؛ `capacity_reservation_items` مقدار تخصیص‌یافته از هر Pool را نگه می‌دارد.

Capacity Reservation با `quota_leases` متفاوت است:
- Quota Lease سهمیه حجم مشتری را کنترل می‌کند.
- Capacity Reservation منابع عملیاتی زیرساخت را کنترل می‌کند.
- هر دو از طریق همان Assignment مرتبط می‌شوند، اما چرخه عمر و شمارنده‌های مستقل دارند.

## 2. قرارداد capacity_reservations

فیلدهای منطقی:
- `id`: شناسه تصادفی TEXT.
- `operation_type`: یکی از `normal` یا `failover`.
- `subscription_id`: اشتراک Assignment.
- `assignment_id`: اجباری؛ هر رزرو دقیقاً متعلق به یک Assignment.
- `decision_id`: اختیاری؛ تصمیم انتخاب Worker.
- `idempotency_key`: یکتا برای جلوگیری از ایجاد رزرو تکراری.
- `status`: یکی از `pending`, `committed`, `released`, `expired`, `failed`.
- `expires_at`, `created_at`, `updated_at`, `released_at`: زمان‌های UTC به Unix milliseconds.

قیود:
- FK ترکیبی `(assignment_id, subscription_id)` به `worker_assignments(id, subscription_id)`.
- `UNIQUE(assignment_id)`: هر Assignment حداکثر یک رزرو اصلی دارد.
- `UNIQUE(decision_id)`: در SQLite چند NULL مجاز است؛ تصمیم اختیاری می‌ماند.
- `idempotency_key` یکتا است.
- حذف فیزیکی ممنوع؛ FKها با RESTRICT/NO ACTION.
- وضعیت نهایی باید `released_at` داشته باشد؛ وضعیت pending/committed نباید آن را داشته باشد.

## 3. قرارداد capacity_reservation_items

هر ردیف دقیقاً یک Pool را در یک رزرو نشان می‌دهد.

فیلدهای منطقی:
- `id`, `reservation_id`, `capacity_pool_id`.
- `requested_amount`: مقدار اولیه رزروشده، عدد صحیح مثبت.
- `reserved_remaining_amount`: بخش رزرو که هنوز در شمارنده Pool باقی است.
- `committed_remaining_amount`: تعهد باقیمانده؛ فقط برای accounting mode از نوع commitment.
- `consumed_amount`: مصرف معتبر اندازه‌گیری‌شده و منتسب به Assignment.
- `released_amount`: مقدار آزادشده بدون مصرف.
- `overage_amount`: بخشی از مصرف واقعی که از مقدار اولیه رزرو فراتر رفته؛ زیرمجموعه consumed_amount است، نه مقدار مصرف جداگانه.
- `item_state`: یکی از `reserved`, `committed`, `awaiting_measurement`, `released`.
- `baseline_observation_id`, `last_observation_id`, `release_observation_id`: ارجاع‌های اختیاری به Observationهای معتبر.
- `created_at`, `transition_at`.

قیود:
- `UNIQUE(reservation_id, capacity_pool_id)`.
- `requested_amount > 0) و تمام شمارنده‌ها نامنفی.
- Pool و Reservation با FK واقعی و RESTRICT متصل می‌شوند.
- `reservation_id` و `capacity_pool_id` پس از ایجاد قلم تغییرناپذیرند؛ اصلاح با لغو/بستن رزرو و ایجاد رزرو صحیح انجام می‌شود.
- تطبیق Scope Pool با Assignment با Trigger بررسی می‌شود: Pool در سطح Worker باید متعلق به Worker همان Assignment و Pool در سطح Account باید متعلق به Account والد همان Worker باشد.
- هر Observation مورد استفاده باید با همان Pool و همان Assignment، نوع منبع، واحد، measurement_kind، epoch و ترتیب گزارش سازگار باشد.

## 4. حسابداری مقادیر و اضافه‌مصرف

برای مصرف تجمعی/تفاضلی، رابطه حسابداری هر قلم:

`requested_amount = reserved_remaining_amount + committed_remaining_amount + (consumed_amount - overage_amount) + released_amount`

`overage_amount` زیرمجموعه مصرف واقعی است. در حالت عادی صفر می‌ماند. اگر مصرف معتبر از مقدار رزروشده بیشتر شود، مصرف واقعی محدود یا حذف نمی‌شود؛ اضافه‌مصرف ثبت و Pool بیش‌ظرفیت می‌شود و رزرو جدید مسدود می‌گردد.

در accounting mode از نوع measured:
- در شروع، مقدار در `reserved_remaining_amount` نگه داشته می‌شود.
- گزارش معتبر مصرف، reserved_remaining را کاهش و consumed را افزایش می‌دهد.
- قلم تا تعیین تکلیف باقی‌مانده در `awaiting_measurement` می‌ماند.

در accounting mode از نوع commitment:
- هنگام فعال‌سازی، مقدار رزرو به `committed_remaining_amount` منتقل می‌شود.
- در پایان Assignment، تعهد باقی‌مانده آزاد می‌شود.
- مصرف اندازه‌گیری‌شده نباید به‌صورت خودکار با commitment مخلوط شود؛ semantics منبع باید صریح باشد.

این رابطه باید در DDL همراه با قیود وابسته به accounting_mode تکمیل شود. اگر semantics یک resource_type با این مدل سازگار نباشد، آن منبع نباید بدون طراحی مدل حسابداری جداگانه وارد Reservation شود.

## 5. تصمیم Gauge برای نسخه اول

در نسخه اول، فقط منابع دارای رفتار مصرفی تجمعی یا تفاضلی اجازه ورود به `capacity_reservations` را دارند.

Gaugeها در MVP فقط Telemetry هستند:
- مقدار لحظه‌ای را جایگزین مقدار قبلی می‌کنند.
- نباید به‌صورت کورکورانه به `consumed_amount` اضافه شوند.
- تا وقتی نگاشت دقیق Gauge به شمارنده Pool، انتساب Assignment و روش تجمیع/آزادسازی اثبات نشده، مجاز به ایجاد Pool یا Reservation نیستند.

این محدودیت برای نسخه اول تصویب شده است و با Resource Registry سازگار است.

## 6. چرخه عمر رزرو

Reservation:
- `pending -> committed`: Assignment فعال شده و تمام اقلام الزامی آماده‌اند.
- `pending -> failed`: عملیات پیش از فعال‌سازی شکست خورده و تمام اقلام آزاد شده‌اند.
- `pending -> expired`: مهلت رزرو تمام شده و تمام اقلام آزاد شده‌اند.
- `committed -> released`: همه اقلام به‌طور کامل تعیین تکلیف و آزاد شده‌اند.

Item:
- `reserved -> committed`: فقط برای Pool با accounting mode از نوع commitment و پس از فعال‌سازی Assignment.
- `reserved -> awaiting_measurement`: فقط برای Pool با accounting mode از نوع measured و پس از فعال‌سازی Assignment.
- `reserved -> released`: شکست پیش از فعال‌سازی.
- `committed -> released`: آزادسازی تعهد باقیمانده.
- `awaiting_measurement -> released`: مصرف و باقی‌مانده رزرو تعیین تکلیف شده‌اند.

مصرف جزئی می‌تواند چندبار ثبت شود؛ idempotency و ترتیب Observation مانع دوباره‌شماری است. انقضای رزرو pending نباید رزرو مربوط به Assignment فعال را آزاد کند.

## 7. اتمیک بودن و idempotency

در یک تراکنش D1:
- بررسی Pool و ظرفیت آزاد، ایجاد Reservation و Items و افزایش شمارنده‌های Pool.
- تغییر وضعیت Assignment و Reservation Items هنگام فعال‌سازی.
- ثبت Observation معتبر، اعمال تغییر شمارنده‌ها و تغییر مقادیر Item.
- آزادسازی شمارنده‌ها و تغییر وضعیت Item.

هر تغییر باید با شرط وضعیت قبلی/نسخه/مقدار باقی‌مانده انجام شود. درخواست تکراری نباید شمارنده را دوباره تغییر دهد. اگر یک Pool از چند Pool لازم ظرفیت نداشته باشد، کل رزرو باید rollback شود.

## 8. مرز Trigger و لایه سرویس

قابل اعمال در SQLite:
- CHECK برای مثبت‌بودن و نامنفی‌بودن مقدارها.
- UNIQUE برای idempotency و یکتایی Reservation/Pool.
- FK ترکیبی Assignment/Subscription.
- FK به Pool و Reservation.
- Trigger برای تطبیق Scope، جلوگیری از انتقال وضعیت غیرمجاز و کنترل سازگاری Observation.
- Triggerهای تکمیلی برای اطمینان از اینکه Reservation فقط پس از آماده‌شدن تمام Items commit و فقط پس از آزادشدن تمام Items نهایی می‌شود.

نیازمند لایه سرویس/Repository و تراکنش D1:
- اعتبارسنجی Resource Registry و منبع authoritative.
- محاسبه cumulative delta و deduplication رویدادهای delta.
- تفسیر measurement_epoch و sequence_number.
- به‌روزرسانی شمارنده‌های Pool در تراکنش.
- جلوگیری از رقابت رزروهای هم‌زمان با UPDATE شرطی/version.
- reconciliation دوره‌ای شمارنده‌ها.

Trigger به‌تنهایی مرز امنیتی قابل اتکایی برای تشخیص UPDATE داخلی از UPDATE مستقیم برنامه ایجاد نمی‌کند؛ دسترسی به نوشتن شمارنده‌ها باید در Repository محدود و آزمون شود.

## 9. Indexهای پایه

- `capacity_reservations`: UNIQUE(assignment_id), UNIQUE(idempotency_key), UNIQUE(decision_id).
- `capacity_reservation_items`: UNIQUE(reservation_id, capacity_pool_id).
- Index روی `(capacity_pool_id, item_state)).
- Index روی `(reservation_id, item_state)).
- Index روی `(status, expires_at)) برای رزروهای pending قابل انقضا.
- Index روی `(subscription_id, status)) برای جست‌وجوی رزروهای اشتراک.

## 10. وضعیت و گام بعد

- قرارداد مفهومی Reservation و Item با تأیید مالک پروژه تثبیت شد.
- در MVP، Gauge فقط Telemetry است و در Reservation شرکت نمی‌کند.
- این سند SQL اجرایی یا Migration نیست.
- گام بعد: طراحی `capacity_report_inbox` و `capacity_observations`، شامل idempotency، epoch/sequence، انتساب Assignment، اعتبارسنجی Pool و روش امن اعمال اندازه‌گیری.
- پس از تثبیت Inbox/Observation، طراحی DDL کامل، Triggerها و آزمون‌های D1 انجام می‌شود.


## 11. تکمیل مصوب ممیزی: دفتر رویداد حسابداری ظرفیت

برای حفظ تاریخچه آزادسازی و اصلاح گزارش دیررس، جدول append-only زیر به مدل ظرفیت افزوده می‌شود:

`capacity_accounting_events`

هر رویداد نشان‌دهنده یک تغییر حسابداری قطعی و غیرقابل‌حذف است. فیلدهای منطقی پیشنهادی:
- `id`: شناسه TEXT.
- `capacity_pool_id`: Pool مربوط.
- `reservation_id` و `reservation_item_id`: ارجاع به رزرو/قلم، در صورت ارتباط.
- `assignment_id`: Assignment منتسب؛ برای رویدادهای مصرف و اصلاح مصرف الزامی.
- `observation_id`: Observation مبدأ، برای رویدادهای مبتنی بر اندازه‌گیری.
- `event_type`: نوع رویداد مانند reserve، commit، consume، release، late_adjustment یا reconciliation_adjustment.
- `accounting_mode`: snapshot قرارداد Pool هنگام رویداد.
- `amount`: مقدار صحیح نامنفی و واحد آن مطابق Pool.
- `idempotency_key`: کلید یکتای رویداد.
- `occurred_at` و `recorded_at`: زمان رخداد و ثبت.
- `metadata_json`: جزئیات غیرحساس و نسخه قرارداد، در صورت نیاز.

این جدول دفتر رویداد حسابداری است، نه جایگزین Inbox یا Observation. Inbox گزارش خام را نگه می‌دارد؛ Observation اندازه‌گیری اعتبارسنجی‌شده را؛ Accounting Event تغییر اثرگذار بر حساب Pool را.

### 11.1 اصول دفتر رویداد

- رویدادها پس از ثبت UPDATE یا DELETE نمی‌شوند؛ اصلاح فقط با رویداد جبرانی جدید انجام می‌شود.
- هر رویداد اثرگذار بر Pool، Event و به‌روزرسانی شمارنده‌های جاری را در یک تراکنش D1 ثبت می‌کند.
- idempotency رویداد باید مانع اعمال دوباره همان اثر شود.
- شمارنده‌های `capacity_pools` projection جاری دفتر رویداد هستند؛ باید امکان بازسازی و reconciliation آن‌ها از رویدادها وجود داشته باشد.
- رویداد late_adjustment به تاریخچه آزادسازی قبلی دست نمی‌زند و Reservation/Item بسته را دوباره فعال نمی‌کند.
- اگر اصلاح تاریخی با invariant فعلی سازگار نباشد، اختلاف و over-capacity ثبت و رزرو جدید متوقف می‌شود؛ مصرف واقعی حذف یا منفی نمی‌شود.

### 11.2 جدایی measured و commitment

دو accounting mode مستقل باقی می‌مانند:

- `measured`: occupied = consumed + reserved.
- `commitment`: occupied = committed + reserved.

برای Pool از نوع measured، رویدادهای consume و late_adjustment می‌توانند consumed را تغییر دهند. برای Pool از نوع commitment، رویدادهای commit و release تعهد، committed را تغییر می‌دهند. مقدار اندازه‌گیری‌شده مصرف نباید به committed اضافه شود یا در فرمول occupied این Pool دوباره‌شماری شود.

اگر منبع commitment به داده مصرف واقعی نیز نیاز داشته باشد، آن داده فقط در تاریخچه/Telemetry نگهداری می‌شود و بدون قرارداد حسابداری جداگانه وارد شمارنده occupied نمی‌شود.

فیلدهای Item باید با این تفکیک تفسیر شوند: `consumed_amount` فقط برای حسابداری measured در محاسبه occupied اثر دارد؛ `committed_remaining_amount` فقط برای commitment. قیود و Triggerهای DDL باید ترکیب ناسازگار را رد کنند.

## 12. وضعیت

- اضافه‌شدن `capacity_accounting_events` به مدل مفهومی با تأیید مالک پروژه انجام شد.
- این سند هنوز DDL یا Migration اجرایی نیست.
- گام بعد: طراحی DDL دفتر رویداد، Pool projection و reconciliation، همراه با آزمون اصلاح دیررس و جدایی accounting mode.


## 13. مشخصات دقیق دفتر رویداد و بردار تغییرات

برای رفع ابهام در معنای `amount`، دفتر رویداد از یک مقدار مثبت مبهم استفاده نمی‌کند. هر Event یک بردار تغییر علامت‌دار ثبت می‌کند؛ مقدار مثبت افزایش و مقدار منفی کاهش است.

### 13.1 ستون‌های منطقی نهایی‌شده برای طراحی DDL

| ستون | نوع منطقی | Null | معنا |
|---|---|---:|---|
| `id` | TEXT | خیر | شناسه تصادفی Event |
| `capacity_pool_id` | TEXT | خیر | Pool هدف |
| `reservation_id` | TEXT | بله | رزرو مرتبط |
| `reservation_item_id` | TEXT | بله | قلم رزرو مرتبط |
| `assignment_id` | TEXT | بله | Assignment منتسب؛ برای مصرف الزامی |
| `observation_id` | TEXT | بله | Observation مبدأ؛ برای مصرف اندازه‌گیری‌شده الزامی |
| `event_type` | TEXT | خیر | reserve / commit / consume / release / late_adjustment / reconciliation_adjustment |
| `accounting_mode` | TEXT | خیر | snapshot از measured یا commitment Pool |
| `unit` | TEXT | خیر | snapshot واحد Pool |
| `delta_reserved_amount` | INTEGER | خیر | تغییر reserved؛ مثبت یا منفی |
| `delta_consumed_amount` | INTEGER | خیر | تغییر مصرف measured؛ مثبت یا منفی |
| `delta_committed_amount` | INTEGER | خیر | تغییر commitment؛ مثبت یا منفی |
| `delta_released_amount` | INTEGER | خیر | تغییر تاریخچه مقدار آزادشده در Item |
| `delta_overage_amount` | INTEGER | خیر | تغییر اضافه‌مصرف Item |
| `idempotency_key` | TEXT | خیر | کلید یکتای سراسری Event |
| `reverses_event_id` | TEXT | بله | Event قبلی که این Event دقیقاً آن را خنثی می‌کند؛ فقط برای reversal مجاز |
| `reason_code` | TEXT | بله | کد علت کنترل‌شده؛ برای reconciliation اجباری |
| `occurred_at` | INTEGER | خیر | زمان وقوع اثر |
| `recorded_at` | INTEGER | خیر | زمان ثبت در D1 |
| `metadata_json` | TEXT | بله | جزئیات غیرحساس و محدود |

همه مقدارهای delta از نوع INTEGER و در محدوده امن عددی برنامه هستند. برای رویدادهای عادی، شکل بردار باید با event_type و accounting_mode سازگار باشد؛ CHECK/Triggerهای دقیق در DDL تعریف می‌شوند. مقدارهای صفر برای deltaهای نامرتبط الزامی‌اند، نه NULL.

### 13.2 اثر Event بر Projectionها

سه شمارنده Pool از بردار Event به‌روزرسانی می‌شوند:

- `capacity_pools.reserved_amount += delta_reserved_amount`
- `capacity_pools.consumed_amount += delta_consumed_amount`
- `capacity_pools.committed_amount += delta_committed_amount`

مقادیر Item نیز از همان Event به‌روزرسانی می‌شوند:

- `reserved_remaining_amount += delta_reserved_amount`
- `consumed_amount += delta_consumed_amount`
- `committed_remaining_amount += delta_committed_amount`
- `released_amount += delta_released_amount`
- `overage_amount += delta_overage_amount`

در Event فاقد Reservation Item، تمام deltaهای مخصوص Item یعنی `delta_released_amount` و `delta_overage_amount` باید صفر باشند. رویدادهای مصرف مشتری/Assignment باید به Pool، Assignment، Reservation Item و Observation سازگار متصل باشند؛ Eventهای reconciliation سطح Pool می‌توانند بدون Item باشند، ولی reason_code و ممیزی اجباری دارند.

### 13.3 الگوهای مجاز رویدادها

| Event | Pool/Item effect |
|---|---|
| reserve | `delta_reserved_amount > 0` |
| commit | `delta_reserved_amount < 0` و `delta_committed_amount > 0`؛ فقط commitment |
| consume | measured: `delta_reserved_amount <= 0`, `delta_consumed_amount > 0`; overage فقط به اندازه بخش مصرفی خارج از رزرو |
| release | measured: reserved کاهش؛ commitment: committed کاهش؛ `delta_released_amount > 0` |
| late_adjustment | measured: `delta_consumed_amount > 0` و `delta_overage_amount > 0`؛ reserved و released قبلی بدون تغییر |
| reconciliation_adjustment | تغییر کنترل‌شده و ممیزی‌شده Projection؛ بدون بازنویسی Event تاریخی |

در `consume`، بخش مصرفی که هنوز از رزرو باقی‌مانده پوشش می‌گیرد، reserved را کاهش می‌دهد. فقط بخش فراتر از باقی‌مانده رزرو به overage افزوده می‌شود. در `late_adjustment` که پس از بسته‌شدن Item می‌رسد، مصرف جدید به‌عنوان overage ثبت می‌شود و هیچ reserved/released قبلی تغییر نمی‌کند.

### 13.4 مثال قطعی اصلاح دیررس

برای Item با درخواست 100:
- رزرو اولیه: Event با `delta_reserved=+100`.
- مصرف ثبت‌شده 40: Event با `delta_reserved=-40`, `delta_consumed=+40`.
- آزادسازی 60: Event با `delta_reserved=-60`, `delta_released=+60`.
- گزارش دیررس 3: Event با `delta_consumed=+3`, `delta_overage=+3`.

Projection نهایی Item:
- reserved_remaining = 0
- consumed = 43
- released = 60
- overage = 3

رابطه تاریخی حفظ می‌شود:

`requested = reserved_remaining + committed_remaining + (consumed - overage) + released`

یعنی `100 = 0 + 0 + (43 - 3) + 60`.

در Pool از نوع measured، occupied از 40 به 43 افزایش می‌یابد. آزادسازی تاریخی 60 دست‌نخورده می‌ماند.

### 13.5 جدایی کامل دو Accounting Mode

- در Pool نوع measured، `delta_committed_amount` همیشه صفر است و committed_amount Pool همیشه صفر می‌ماند.
- در Pool نوع commitment، `delta_consumed_amount` همیشه صفر است و consumed_amount Pool همیشه صفر می‌ماند.
- رویداد مصرف اندازه‌گیری‌شده برای منبع commitment، فقط Telemetry است و اجازه تغییر committed یا occupied ندارد.
- `delta_released_amount` تاریخچه Item است و در فرمول occupied Pool وارد نمی‌شود.
- هر Event باید accounting_mode و unit فعلی Pool را snapshot کند؛ ناسازگاری snapshot با Pool هنگام درج رد می‌شود.

### 13.6 Reversal و اصلاح

Event تاریخی حذف یا UPDATE نمی‌شود. اگر یک Event اشتباه بوده و شرایط اثبات reversal وجود داشته باشد، Event جبرانی با `reverses_event_id` ثبت می‌شود؛ در MVP هر Event حداکثر یک‌بار و فقط به‌صورت reversal کامل خنثی می‌شود. اصلاح جزئی، اگر لازم شد، با Event جدید و reason_code مشخص انجام می‌شود، نه با تغییر Event قبلی.

Reconciliation معمولی نباید به‌صورت دلخواه مقدار مصرف واقعی را کم کند. هر کاهش شمارنده نیازمند علت مستند، منبع معتبر و آزمون اثر بر تمام Itemهای مرتبط است. تا زمان وجود قرارداد مطمئن، مغایرت به‌عنوان discrepancy ثبت و رزرو جدید متوقف می‌شود.

## 14. وضعیت طراحی

- بردار delta علامت‌دار به‌جای amount مبهم تعریف شد.
- اثر هر Event بر Pool projection و Item projection تفکیک شد.
- مثال late report با حفظ آزادسازی تاریخی و ثبت overage تثبیت شد.
- این مشخصات ورودی طراحی DDL است؛ هنوز SQL اجرایی یا Migration ایجاد نشده است.
