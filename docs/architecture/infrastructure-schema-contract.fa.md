# قرارداد Schema جداول پایه زیرساخت و تخصیص VIRAN

**تاریخ:** 2026-12-03  
**شاخه هدف:** develop  
**وضعیت:** قرارداد طراحی ستون‌ها و قیود؛ هنوز Migration اجرایی یا تست‌شده نیست.

این سند قرارداد چهار جدول پایه را تثبیت می‌کند: `cloudflare_accounts`، `workers`، `worker_assignments` و `capacity_pools`. قرارداد باید با ERD و بخش 28 سند تجارت/اشتراک خوانده شود. در صورت تعارض، تصمیم‌های مصوب بخش 28 و این قرارداد دقیق‌ترِ جداول پایه مرجع هستند.

## 1. قواعد مشترک

- شناسه‌های داخلی از نوع `TEXT` با مقدار تصادفی امن هستند.
- زمان‌ها به‌صورت Unix milliseconds و UTC و از نوع `INTEGER` ذخیره می‌شوند.
- شمارنده‌های ظرفیت و حجم از نوع `INTEGER` هستند؛ مقدار منفی ممنوع است.
- جدول‌ها در D1 با `STRICT` ساخته شوند.
- حذف فیزیکی Account، Worker، Assignment و Pool در مسیر عادی برنامه ممنوع است؛ وضعیت و تاریخچه نگهداری می‌شود.
- کلیدهای خارجی با `ON DELETE RESTRICT` تعریف شوند.
- تغییر وضعیت و invariants چندجدولی در لایه دامنه/Repository و در موارد مناسب Trigger کنترل می‌شوند؛ صرفاً مخفی‌کردن گزینه در Telegram امنیت محسوب نمی‌شود.
- مقدار `NULL` در ظرفیت عملیاتی به معنی نامعلوم است، نه صفر و نه ظرفیت نامحدود؛ در این حالت رزرو جدید ممنوع است.

## 2. جدول cloudflare_accounts

### هدف
ثبت حساب‌های Cloudflare تحت مدیریت VIRAN. این جدول مرجع مالکیت Workerها و Poolهای سطح Account است.

### ستون‌ها

| ستون | نوع | Null | قاعده |
|---|---|---:|---|
| id | TEXT | خیر | PK |
| label | TEXT | خیر | نام داخلی مدیریتی؛ UNIQUE |
| cloudflare_account_id | TEXT | خیر | شناسه حساب ارائه‌دهنده؛ UNIQUE |
| status | TEXT | خیر | active / management_degraded / suspected / unhealthy / recovering / disabled |
| api_token_ciphertext | TEXT | خیر | فقط ciphertext؛ هرگز token خام |
| token_key_version | INTEGER | خیر | نسخه کلید رمزنگاری |
| token_fingerprint | TEXT | بله | اثر انگشت غیرقابل‌بازگشت برای تشخیص تغییر؛ بدون افشای token |
| last_api_success_at | INTEGER | بله | آخرین موفقیت API |
| last_api_failure_at | INTEGER | بله | آخرین شکست API |
| last_api_error_code | TEXT | بله | کد خطای پاک‌سازی‌شده، بدون secret |
| created_at | INTEGER | خیر | زمان ایجاد |
| updated_at | INTEGER | خیر | آخرین تغییر |
| disabled_at | INTEGER | بله | زمان غیرفعال‌سازی |

### قیود و Indexها
- `PRIMARY KEY(id)`
- `UNIQUE(label)`
- `UNIQUE(cloudflare_account_id)`
- `CHECK(status IN (...))`
- `CHECK(token_key_version > 0)`
- `CHECK(length(api_token_ciphertext) > 0)`
- Index روی `(status, updated_at)` برای پایش و انتخاب حساب.

### قواعد رفتاری
- token فقط در مسیر Account Manager رمزگشایی می‌شود؛ در خروجی API، Telegram، لاگ و داده Worker قرار نمی‌گیرد.
- چرخش token با ثبت نسخه جدید و Audit انجام می‌شود؛ token قدیمی در log یا تاریخچه plaintext ذخیره نمی‌شود.
- شکست API به‌تنهایی اثبات قطعی خرابی مسیر سرویس مشتری نیست. وضعیت‌های Account طبق آستانه‌های Health مصوب تغییر می‌کنند.
- غیرفعال‌سازی Account مانع تخصیص جدید می‌شود؛ تاریخچه Worker و Assignment حذف نمی‌شود.

## 3. جدول workers

### هدف
ثبت هر Cloudflare Worker قابل مدیریت، با تعلق قطعی به یک Account.

### ستون‌ها

| ستون | نوع | Null | قاعده |
|---|---|---:|---|
| id | TEXT | خیر | PK |
| account_id | TEXT | خیر | FK به cloudflare_accounts |
| worker_name | TEXT | خیر | نام Worker در حساب؛ یکتا در همان Account |
| service_url | TEXT | بله | آدرس سرویس؛ فقط داده عملیاتی، نه credential مشتری |
| status | TEXT | خیر | provisioning / active / degraded / suspected / unhealthy / recovering / disabled / deleted |
| protocol_capabilities_json | TEXT | خیر | JSON معتبر از پروتکل‌های پشتیبانی‌شده |
| region_hint | TEXT | بله | برچسب منطقه‌ای اختیاری؛ نه مرجع قطعی موقعیت |
| last_heartbeat_at | INTEGER | بله | آخرین heartbeat |
| last_service_check_at | INTEGER | بله | آخرین آزمون مسیر واقعی |
| last_service_success_at | INTEGER | بله | آخرین آزمون موفق |
| consecutive_heartbeat_failures | INTEGER | خیر | پیش‌فرض صفر، غیرمنفی |
| consecutive_service_failures | INTEGER | خیر | پیش‌فرض صفر، غیرمنفی |
| created_at | INTEGER | خیر | زمان ایجاد |
| updated_at | INTEGER | خیر | آخرین تغییر |
| disabled_at | INTEGER | بله | زمان غیرفعال‌سازی |

### قیود و Indexها
- `PRIMARY KEY(id)`
- `FOREIGN KEY(account_id) REFERENCES cloudflare_accounts(id) ON DELETE RESTRICT`
- `UNIQUE(id, account_id)` برای FK ترکیبی Assignment.
- `UNIQUE(account_id, worker_name)`
- `CHECK(json_valid(protocol_capabilities_json))`
- شمارنده‌های شکست `CHECK(... >= 0)`
- Index روی `(account_id, status)` و `(status, last_service_check_at)`.

### قواعد رفتاری
- هر Worker دقیقاً متعلق به یک Account است و Account آن پس از ایجاد، در مسیر عادی تغییر نمی‌کند. انتقال بین حساب‌ها به‌صورت Worker جدید در Account مقصد و Assignment مهاجرت‌یافته انجام می‌شود.
- `status='active'` به‌تنهایی برای انتخاب کافی نیست؛ eligibility باید Health، ظرفیت، پروتکل، مسیر سرویس و سلامت صف گزارش مصرف را نیز بررسی کند.
- heartbeat و service check دو شاهد مستقل‌اند؛ یک timeout منفرد Failover ایجاد نمی‌کند.
- تغییر قابلیت پروتکل باید با آزمون سازگاری و ثبت زمان/نسخه انجام شود؛ JSON صرفاً ادعای پیکربندی است و جای آزمون واقعی را نمی‌گیرد.

## 4. جدول worker_assignments

### هدف
تاریخچه اتصال یک Subscription به یک Worker مشخص. Assignment مالک چرخه عمر سرویس روی Worker است و نقطه اتصال Quota Lease و Capacity Reservation محسوب می‌شود.

### ستون‌ها

| ستون | نوع | Null | قاعده |
|---|---|---:|---|
| id | TEXT | خیر | PK |
| subscription_id | TEXT | خیر | FK به subscriptions |
| worker_id | TEXT | خیر | FK ترکیبی به Worker |
| account_id | TEXT | خیر | کپی کنترل‌شده برای FK ترکیبی و گزارش |
| generation | INTEGER | خیر | شماره نسل افزایشی در همان Subscription |
| status | TEXT | خیر | provisioning / active / draining / ended / failed / revoked |
| operation_type | TEXT | خیر | normal / failover |
| idempotency_key | TEXT | خیر | یکتا در دامنه عملیات تخصیص |
| created_at | INTEGER | خیر | زمان ایجاد |
| provisioning_started_at | INTEGER | بله | شروع provisioning |
| activated_at | INTEGER | بله | فعال‌شدن واقعی سرویس |
| draining_at | INTEGER | بله | شروع draining |
| ended_at | INTEGER | بله | فقط برای وضعیت‌های terminal |
| failure_code | TEXT | بله | کد خطای پاک‌سازی‌شده |
| failure_detail | TEXT | بله | شرح غیرحساس و محدود |
| created_by_decision_id | TEXT | بله | FK به worker_selection_decisions، در صورت وجود |

### قیود و Indexها
- `PRIMARY KEY(id)`
- `FOREIGN KEY(subscription_id) REFERENCES subscriptions(id) ON DELETE RESTRICT`
- `FOREIGN KEY(worker_id, account_id) REFERENCES workers(id, account_id) ON DELETE RESTRICT`
- `UNIQUE(id, subscription_id)` برای اتصال دقیق Quota Lease و Usage Batch.
- `UNIQUE(id, worker_id, account_id)` برای اعتبارسنجی Pool و Reservation Item.
- `UNIQUE(subscription_id, generation)`
- `UNIQUE(idempotency_key)` در صورتی که کلید در کل جدول سراسری تولید شود؛ دامنه نهایی کلید باید در قرارداد Idempotency مشترک تثبیت شود.
- Partial UNIQUE: فقط یک Assignment با `status='active'` برای هر Subscription.
- Index روی `(subscription_id, created_at)` و `(worker_id, status)`.
- `CHECK(generation > 0)`
- `CHECK(status IN (...))` و `CHECK(operation_type IN ('normal','failover'))`
- `CHECK(ended_at IS NULL OR status IN ('ended','failed','revoked'))`
- `CHECK(status NOT IN ('ended','failed','revoked') OR ended_at IS NOT NULL)`؛ برای داده‌های انتقالی، زمان terminal باید در همان تراکنش تغییر وضعیت ثبت شود.

### ماشین حالت
- `provisioning -> active | failed | revoked`
- `active -> draining | ended | failed | revoked`
- `draining -> ended | failed | revoked`
- `ended`، `failed` و `revoked` terminal هستند و بازفعال نمی‌شوند.
- ورود به `draining` مقدار `ended_at` را تنظیم نمی‌کند.
- Trigger یا منطق تراکنشی باید انتقال‌های غیرمجاز را رد کند.
- در Failover، Assignment مقصد ابتدا `provisioning` می‌شود؛ پس از آماده‌بودن مقصد، تغییر وضعیت Assignment قدیم و فعال‌شدن مقصد در یک تراکنش D1 انجام می‌شود. Partial UNIQUE تضمین می‌کند دو Assignment فعال هم‌زمان باقی نمانند.
- گزارش دیررس مصرف از Assignment قدیمی فقط در صورت اعتبار Lease، epoch، sequence و idempotency پذیرفته می‌شود؛ این پذیرش مجوز ترافیک جدید روی Assignment قدیمی نیست.

## 5. جدول capacity_pools

### هدف
نمایش ظرفیت یک منبع مشخص در Scope حساب یا Worker. هر Pool دقیقاً یک Scope دارد و قرارداد حسابداری و اندازه‌گیری آن پس از ایجاد ثابت است.

### ستون‌ها

| ستون | نوع | Null | قاعده |
|---|---|---:|---|
| id | TEXT | خیر | PK |
| account_id | TEXT | بله | FK به Account؛ یکی از account_id/worker_id باید پر باشد |
| worker_id | TEXT | بله | FK به Worker؛ یکی از account_id/worker_id باید پر باشد |
| resource_type | TEXT | خیر | کد منبع؛ فهرست مجاز در قرارداد Resource Registry |
| unit | TEXT | خیر | واحد ثابت منبع |
| accounting_mode | TEXT | خیر | measured / commitment |
| measurement_kind | TEXT | خیر | cumulative / delta / gauge |
| nominal_limit | INTEGER | بله | ظرفیت اسمی؛ NULL یعنی نامعلوم |
| operational_limit | INTEGER | بله | ظرفیت عملیاتی؛ NULL بلوکه‌کننده رزرو جدید |
| consumed_amount | INTEGER | خیر | پیش‌فرض صفر؛ فقط برای measured |
| committed_amount | INTEGER | خیر | پیش‌فرض صفر؛ فقط برای commitment |
| reserved_amount | INTEGER | خیر | پیش‌فرض صفر |
| is_over_capacity | INTEGER | خیر | 0/1؛ نشانگر عبور یا کاهش ظرفیت نسبت به اشغال |
| version | INTEGER | خیر | نسخه افزایشی برای کنترل هم‌زمانی |
| measured_at | INTEGER | بله | زمان آخرین اندازه‌گیری معتبر |
| created_at | INTEGER | خیر | زمان ایجاد |
| updated_at | INTEGER | خیر | آخرین تغییر |

### قیود و Indexها
- `PRIMARY KEY(id)`
- `FOREIGN KEY(account_id) REFERENCES cloudflare_accounts(id) ON DELETE RESTRICT`
- `FOREIGN KEY(worker_id, account_id)` در این جدول قابل استفاده نیست، چون Pool سطح Worker و Pool سطح Account دو Scope جدا هستند؛ برای Worker-level، FK به `workers(id)` کافی است و account_id باید NULL باشد.
- `CHECK((account_id IS NOT NULL AND worker_id IS NULL) OR (account_id IS NULL AND worker_id IS NOT NULL))`
- `CHECK(accounting_mode IN ('measured','commitment'))`
- `CHECK(measurement_kind IN ('cumulative','delta','gauge'))`
- `CHECK(nominal_limit IS NULL OR nominal_limit >= 0)`
- `CHECK(operational_limit IS NULL OR operational_limit >= 0)`
- `CHECK(consumed_amount >= 0 AND committed_amount >= 0 AND reserved_amount >= 0)`
- `CHECK((accounting_mode='measured' AND committed_amount=0) OR (accounting_mode='commitment' AND consumed_amount=0))`
- `CHECK(is_over_capacity IN (0,1))`
- `CHECK(version > 0)`
- Partial UNIQUE: `(account_id, resource_type)` WHERE account_id IS NOT NULL.
- Partial UNIQUE: `(worker_id, resource_type)` WHERE worker_id IS NOT NULL.
- Indexهای کمکی روی Scope و `resource_type`.

### قواعد رفتاری
- Pool دقیقاً یک Scope دارد: Account-level یا Worker-level.
- برای Pool Worker-level، `worker_id` باید به Worker موجود اشاره کند و `account_id` باید NULL باشد. Account والد از جدول Worker به دست می‌آید؛ در Pool دو بار ذخیره نمی‌شود.
- برای Pool Account-level، `account_id` پر و `worker_id` تهی است.
- `accounting_mode` و `measurement_kind` immutable هستند. تغییر قرارداد به معنی ساخت Pool جدید و مهاجرت کنترل‌شده رزروها/اندازه‌گیری‌ها است، نه UPDATE مستقیم.
- در حالت measured: `occupied = consumed_amount + reserved_amount` و `committed_amount=0`.
- در حالت commitment: `occupied = committed_amount + reserved_amount` و `consumed_amount=0`.
- کاهش operational_limit به کمتر از occupied مجاز است تا واقعیت ظرفیت ثبت شود؛ Pool در این وضعیت over-capacity است و رزرو جدید مسدود می‌شود. این وضعیت نباید با CHECK دائمی مانع ثبت اندازه‌گیری واقعی شود.
- اگر `operational_limit IS NULL`، هیچ رزرو جدیدی از Pool مجاز نیست.
- برای gauge، مقدار جاری جایگزین مقدار قبلی می‌شود؛ نباید کورکورانه با مقدار مصرف تجمعی جمع شود. نگاشت دقیق هر resource_type به شمارنده‌های Pool باید در Resource Registry تعریف شود.

## 6. روابط بین چهار جدول

1. `cloudflare_accounts 1:N workers`
2. `cloudflare_accounts 1:N capacity_pools` فقط برای Poolهای Account-level.
3. `workers 1:N worker_assignments`
4. `workers 1:N capacity_pools` فقط برای Poolهای Worker-level.
5. `subscriptions 1:N worker_assignments` با تاریخچه نسل‌ها.
6. `worker_assignments 1:0..1 capacity_reservations`؛ Reservation در جدول ظرفیت تعریف می‌شود، اما Assignment باید پیش از آن وجود داشته باشد.

## 7. کنترل‌های تراکنشی و Triggerهای موردنیاز

### Assignment
- انتقال وضعیت باید با ماشین حالت مصوب سازگار باشد.
- تغییر Assignment فعال و فعال‌سازی مقصد Failover در یک D1 batch انجام شود.
- partial unique index آخرین سد در برابر دو Assignment فعال است.
- generation باید در هر Subscription یکتا و افزایشی باشد؛ تولید مقدار بعدی باید با کنترل هم‌زمانی انجام شود.

### Capacity Pool
- تغییر accounting_mode یا measurement_kind پس از ایجاد ممنوع است.
- رزرو باید در یک تراکنش انجام شود: خواندن نسخه/ظرفیت، بررسی operational_limit و over-capacity، افزایش reserved_amount و ثبت Reservation Item.
- به‌روزرسانی شمارنده‌های Pool فقط از مسیرهای Repository/Trigger تعریف‌شده انجام شود؛ endpoint عمومی نباید شمارنده را مستقیم تغییر دهد.
- چون Triggerهای SQLite راه مطمئنی برای تشخیص UPDATE داخلی Trigger از UPDATE مستقیم برنامه ندارند، محدودیت دسترسی در Repository، تست invariants و reconciliation دوره‌ای نیز لازم است.
- هر تغییر شمارنده باید version را افزایش دهد و عملیات رزرو با شرط نسخه یا شرط ظرفیت، رقابت هم‌زمان را کنترل کند.

## 8. مواردی که عمداً هنوز به DDL نهایی موکول شده‌اند

1. فهرست نهایی `resource_type` و واحدهای مجاز؛ باید به Resource Registry تبدیل شود، نه رشته‌های آزاد.
2. مقدارهای دقیق و مجاز status برای Account و Worker و ماتریس انتقال وضعیت آنها.
3. دامنه نهایی idempotency برای Assignment و قالب کلید.
4. Triggerهای کامل ماشین حالت و immutability پس از تثبیت ترتیب ساخت جداول.
5. راهبرد رمزنگاری token، الگوریتم، nonce/tag و مدیریت کلید خارج D1؛ این سند فقط الزام ذخیره ciphertext را تعیین می‌کند.
6. قاعده دقیق محاسبه و بازتنظیم `is_over_capacity` هنگام تغییر operational_limit و شمارنده‌ها.
7. سیاست جمع‌آوری/انقضای Worker در Cloudflare؛ حذف از ارائه‌دهنده به معنی حذف رکورد تاریخی VIRAN نیست.

## 9. آزمون‌های پذیرش پیش از Migration

- ایجاد Account با شناسه ارائه‌دهنده تکراری رد شود.
- ایجاد Worker با `account_id` ناموجود رد شود.
- تکرار `worker_name` در یک Account رد شود، اما نام یکسان در دو Account متفاوت مجاز باشد.
- Assignment با زوج worker_id/account_id ناسازگار رد شود.
- دو Assignment فعال برای یک Subscription رد شود.
- انتقال از terminal به active رد شود.
- ورود به draining بدون ended_at پذیرفته شود؛ خروج به وضعیت terminal بدون ended_at رد شود.
- Pool با هر دو Scope خالی یا هر دو Scope پر رد شود.
- Pool با accounting_mode و شمارنده ناسازگار رد شود.
- Pool با operational_limit=NULL رزرو جدید نپذیرد.
- کاهش operational_limit به زیر occupied ثبت شود و Pool را برای رزرو جدید مسدود کند.
- تغییر accounting_mode یا measurement_kind پس از ایجاد رد شود.
- تلاش برای حذف Account/Worker/Assignment/Pool دارای سابقه رد شود.

## 10. وضعیت

- قرارداد ستون‌ها و قیود چهار جدول پایه در این سند تعریف شده است.
- این سند هنوز SQL DDL یا Migration اجرایی نیست.
- پیش از DDL باید Resource Registry، وضعیت‌های نهایی و ارتباط ظرفیت Reservation Item با Scope Pool در سند تکمیلی تثبیت و سپس با ERD تطبیق داده شود.


## 10. قرارداد جدول capacity_accounting_events

این جدول دفتر append-only تغییرات حسابداری ظرفیت است. Inbox گزارش خام و Observation اندازه‌گیری معتبر را نگه می‌دارند؛ این جدول فقط اثر حسابداری قطعی بر Pool و Reservation Item را ثبت می‌کند.

### ستون‌های منطقی

| ستون | نوع | Null | قاعده |
|---|---|---:|---|
| id | TEXT | خیر | PK |
| capacity_pool_id | TEXT | خیر | FK به capacity_pools |
| reservation_id | TEXT | بله | FK به capacity_reservations |
| reservation_item_id | TEXT | بله | FK به capacity_reservation_items |
| assignment_id | TEXT | بله | FK به worker_assignments؛ برای consume/late_adjustment الزامی |
| observation_id | TEXT | بله | FK یکتا/کنترل‌شده به capacity_observations؛ برای مصرف اندازه‌گیری‌شده الزامی |
| event_type | TEXT | خیر | reserve / commit / consume / release / late_adjustment / reconciliation_adjustment |
| accounting_mode | TEXT | خیر | snapshot قرارداد Pool |
| unit | TEXT | خیر | snapshot واحد Pool |
| delta_reserved_amount | INTEGER | خیر | تغییر علامت‌دار شمارنده reserved |
| delta_consumed_amount | INTEGER | خیر | تغییر علامت‌دار شمارنده consumed |
| delta_committed_amount | INTEGER | خیر | تغییر علامت‌دار شمارنده committed |
| delta_released_amount | INTEGER | خیر | تغییر تاریخچه released در Item |
| delta_overage_amount | INTEGER | خیر | تغییر overage در Item |
| idempotency_key | TEXT | خیر | UNIQUE سراسری |
| reverses_event_id | TEXT | بله | FK خودارجاعی؛ reversal کامل |
| reason_code | TEXT | بله | برای reconciliation اجباری |
| occurred_at | INTEGER | خیر | زمان اثر |
| recorded_at | INTEGER | خیر | زمان ثبت D1 |
| metadata_json | TEXT | بله | JSON غیرحساس و محدود |

### قیود و رفتار

- جدول STRICT، کلید اصلی TEXT و FKها با ON DELETE RESTRICT.
- UPDATE و DELETE رکوردهای Event ممنوع؛ Triggerهای منع تغییر در DDL تعریف می‌شوند.
- idempotency_key یکتا است؛ retry همان Event باید همان کلید و همان بردار تغییر را استفاده کند.
- Pool، Reservation، Item، Assignment و Observation باید از نظر Scope و تعلق به هم سازگار باشند. قیود ترکیبی لازم در DDL تعیین می‌شوند.
- Eventهای مصرف و اصلاح مصرف به Assignment تاریخی مشخص متصل‌اند؛ Assignment terminal می‌تواند منبع گزارش دیررس باشد، اما احیا نمی‌شود.
- هر Event و به‌روزرسانی Pool/Item projection در یک D1 batch اتمیک انجام می‌شوند.
- Projectionهای Pool از delta_reserved، delta_consumed و delta_committed به‌روزرسانی می‌شوند؛ delta_released و delta_overage فقط به Item تعلق دارند.
- در measured، delta_committed باید صفر باشد؛ در commitment، delta_consumed باید صفر باشد.
- مقادیر منفی delta مجازند چون برای کاهش شمارنده در release/commit و reversal لازم‌اند؛ اما الگوی هر Event و نتیجه نهایی شمارنده‌ها باید کنترل شود.
- reconciliation_adjustment بدون reason_code و Audit معتبر رد می‌شود.
- reversal به Event قبلی همان Pool محدود است و در MVP فقط reversal کامل و حداکثر یک‌بار برای هر Event مجاز است.

### رابطه با ظرفیت Pool

`occupied = consumed_amount + reserved_amount` برای measured.

`occupied = committed_amount + reserved_amount` برای commitment.

`operational_limit IS NULL` یا `is_over_capacity=1` رزرو جدید را مسدود می‌کند. افت operational_limit زیر occupied مجاز است و باید over-capacity را فعال کند.

شمارنده‌های Pool Projection هستند، نه تاریخچه مستقل. Reconciliation باید بتواند آنها را با جمع Eventهای معتبر مقایسه و اختلاف را گزارش کند. هیچ Event تاریخی برای همسان‌سازی Projection بازنویسی نمی‌شود.

### وضعیت

این بخش قرارداد ستون‌ها و قیود مفهومی را دقیق می‌کند؛ هنوز DDL، Trigger یا تست D1 اجرا نشده است.
