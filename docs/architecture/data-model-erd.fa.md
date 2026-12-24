# ERD یکپارچه و قرارداد روابط داده VIRAN

**تاریخ:** 2026-12-03  
**شاخه:** develop  
**وضعیت:** پیش‌نویس ERD برای تثبیت روابط و قیود پیش از تولید DDL؛ این سند Migration اجرایی نیست.

## 1. هدف و قواعد پایه

این سند نقشه یکپارچه داده VIRAN را از هویت کاربر تا خرید، اشتراک، تخصیص Worker، ظرفیت و اندازه‌گیری نشان می‌دهد.

قواعد:
1. کلیدهای داخلی TEXT و شناسه تصادفی امن هستند؛ Telegram ID فقط در user_identities.provider_user_id و به‌صورت TEXT ذخیره می‌شود.
2. زمان‌ها Unix milliseconds و UTC؛ حجم integer byte؛ مبلغ integer IRR است. FLOAT/REAL برای پول و حجم ممنوع است.
3. تاریخچه مالی، سفارش، مصرف، Assignment، تصمیم انتخاب و Observation حذف فیزیکی نمی‌شود.
4. ارتباط‌های حیاتی با Foreign Key واقعی SQLite تعریف می‌شوند؛ scope_type/scope_id یا reference_type/reference_id جایگزین FK نیستند.
5. Subscription فیلد current_assignment_id ندارد؛ تخصیص جاری از worker_assignments با status='active' استخراج می‌شود.
6. Quota Lease و Capacity Reservation مستقل‌اند و فقط با Assignment مشترک به هم مرتبط می‌شوند.
7. گزارش مصرف مشتری و گزارش ظرفیت زیرساخت، جدول و مسیر پردازش جدا دارند.

## 2. نقشه کلان ERD

~~~mermaid
erDiagram
    USERS ||--o{ USER_IDENTITIES : identifies
    USERS ||--o{ USER_ROLES : receives
    ROLES ||--o{ USER_ROLES : grants
    ROLES ||--o{ ROLE_PERMISSIONS : contains
    PERMISSIONS ||--o{ ROLE_PERMISSIONS : assigned

    USERS ||--o{ WALLETS : owns
    WALLETS ||--o| LEDGER_ACCOUNTS : represented_by
    LEDGER_ACCOUNTS ||--o{ LEDGER_ENTRIES : posts
    LEDGER_TRANSACTIONS ||--|{ LEDGER_ENTRIES : contains
    USERS ||--o{ DEPOSIT_REQUESTS : submits
    USERS ||--o{ ORDERS : places

    ORDERS ||--|{ ORDER_ITEMS : contains
    PRODUCTS ||--o{ PRODUCT_VERSIONS : versions
    PRODUCT_VERSIONS ||--o{ ORDER_ITEMS : snapshots
    ORDER_ITEMS ||--o| SUBSCRIPTIONS : provisions
    SUBSCRIPTIONS ||--o{ SUBSCRIPTION_CREDENTIALS : has
    SUBSCRIPTIONS ||--o{ USAGE_BATCHES : consumes
    SUBSCRIPTIONS ||--o{ QUOTA_LEASES : grants
    SUBSCRIPTIONS ||--o{ WORKER_ASSIGNMENTS : assigned_history

    CLOUDFLARE_ACCOUNTS ||--o{ WORKERS : hosts
    WORKERS ||--o{ WORKER_ASSIGNMENTS : serves
    WORKER_ASSIGNMENTS ||--o{ QUOTA_LEASES : authorizes
    QUOTA_LEASES ||--o{ USAGE_BATCHES : accounts

    WORKER_ASSIGNMENTS ||--o| CAPACITY_RESERVATIONS : reserves
    CAPACITY_RESERVATIONS ||--|{ CAPACITY_RESERVATION_ITEMS : contains
    CAPACITY_POOLS ||--o{ CAPACITY_RESERVATION_ITEMS : reserves_from
    CLOUDFLARE_ACCOUNTS ||--o{ CAPACITY_POOLS : account_scope
    WORKERS ||--o{ CAPACITY_POOLS : worker_scope

    SUBSCRIPTIONS ||--o{ WORKER_SELECTION_DECISIONS : evaluated_for
    WORKER_SELECTION_DECISIONS ||--o{ WORKER_SELECTION_CANDIDATES : evaluates
    WORKERS ||--o{ WORKER_SELECTION_CANDIDATES : candidate
    WORKER_SELECTION_DECISIONS o|--o{ CAPACITY_RESERVATIONS : selected_by

    CAPACITY_POOLS ||--o{ CAPACITY_REPORT_INBOX : receives
    WORKER_ASSIGNMENTS o|--o{ CAPACITY_REPORT_INBOX : attributed_to
    CAPACITY_REPORT_INBOX ||--o| CAPACITY_OBSERVATIONS : validates_into
    CAPACITY_POOLS o|--o{ CAPACITY_OBSERVATIONS : measures
    WORKER_ASSIGNMENTS o|--o{ CAPACITY_OBSERVATIONS : observed_for

    USERS ||--o{ AUDIT_LOGS : actor
~~~

نمودار روابط دامنه را نشان می‌دهد. nullable بودن FKها و قیدهای ترکیبی در بخش‌های بعد آمده‌اند. Outbox و Audit برای بعضی رخدادهای سیستمی به actor یا aggregate مستقیم نیاز ندارند.

## 3. موجودیت‌ها به تفکیک دامنه

### 3.1 هویت و دسترسی

| جدول | روابط | قید/نکته |
|---|---|---|
| users | ریشه هویت داخلی | شناسه تصادفی؛ بستن حساب به‌جای حذف |
| user_identities | N:1 به users | UNIQUE(provider, provider_user_id)؛ Telegram ID به‌صورت TEXT |
| roles | از طریق user_roles و role_permissions | code یکتا |
| permissions | از طریق role_permissions | code یکتا |
| role_permissions | N:M نقش و مجوز | PK(role_id, permission_id) |
| user_roles | N:M کاربر و نقش با تاریخچه | زمان انتساب/لغو و actor؛ سابقه حفظ شود |

admin_sessions برای MVP لازم نیست و برای توسعه آینده باقی می‌ماند.

### 3.2 مالی

| جدول | روابط | قید/نکته |
|---|---|---|
| wallets | N:1 به users | UNIQUE(user_id, currency_code)، cached balance و version |
| ledger_accounts | حساب‌های مشتری و سیستمی | کد یکتا؛ حساب مشتری باید ارتباط صریح با Wallet داشته باشد |
| ledger_transactions | 1:N به ledger_entries | idempotency_key یکتا؛ سند posted تغییرناپذیر |
| ledger_entries | N:1 به transaction و account | مبلغ مثبت؛ هر سند در هر ارز متوازن |
| deposit_requests | N:1 به users | حداکثر یک ledger transaction برای تأیید |
| financial_adjustments | N:1 به wallet و ledger transaction | اصلاح فقط با سند دفترکل؛ دلیل و actor لازم |

**نکته ERD مالی:** reference_type/reference_id در ledger_transactions مرجع عمومی است، نه FK واقعی. برای ارتباط حیاتی سفارش/بازپرداخت، DDL باید FK صریح یا جدول واسط رابطه مالی بسازد. ارتباط Wallet و Ledger Account نیز باید FK صریح و UNIQUE داشته باشد؛ تطبیق owner_user_id و currency در برنامه کافی نیست.

### 3.3 فروش و اشتراک

| جدول | روابط | قید/نکته |
|---|---|---|
| products | 1:N به product_versions | code یکتا |
| product_versions | N:1 به products | UNIQUE(product_id, version_number)، پس از استفاده immutable |
| orders | N:1 به users | order_number و idempotency؛ پول integer IRR |
| order_items | N:1 به orders و product_versions | snapshot مشخصات زمان خرید |
| subscriptions | 0..1 برای هر order_item | UNIQUE(order_item_id)؛ مستقل از Worker |
| subscription_credentials | N:1 به subscriptions | hash یا رمزنگاری امن؛ revoke/rotation |
| usage_batches | N:1 به subscription، assignment و quota lease | batch id، idempotency و sequence؛ فقط payload upload+download |
| quota_leases | N:1 به subscription و دقیقاً یک assignment | سهمیه حجمی مشتری؛ نه ظرفیت زیرساخت |

**قیود ترکیبی برای جلوگیری از اتصال اشتباه:**
- worker_assignments باید UNIQUE(id, subscription_id) داشته باشد.
- quota_leases با FK ترکیبی به همان (assignment_id, subscription_id) متصل شود.
- quota_leases باید UNIQUE(id, subscription_id, assignment_id) داشته باشد.
- usage_batches باید FK ترکیبی به Lease داشته باشد: (lease_id, subscription_id, assignment_id).
- Assignment قدیمی می‌تواند گزارش دیررس معتبر دریافت کند؛ این FK تاریخی مجوز ترافیک جدید نیست.

### 3.4 زیرساخت و تخصیص

| جدول | روابط | قید/نکته |
|---|---|---|
| cloudflare_accounts | 1:N به workers و Poolهای Account | token فقط رمزگذاری‌شده؛ کلید خارج D1 |
| workers | N:1 به Account | UNIQUE(id, account_id) برای FK ترکیبی Assignment |
| worker_assignments | N:1 به subscription و worker | تاریخچه؛ generation یکتا در Subscription |
| worker_selection_decisions | N:1 به subscription؛ Worker انتخاب‌شده اختیاری | یک تصمیم immutable برای هر تلاش منطقی |
| worker_selection_candidates | N:1 به decision و worker | UNIQUE(decision_id, worker_id)، رتبه و علت رد/قبول |

**ساختار حداقلی Assignment:**
- id, subscription_id, worker_id, account_id.
- generation: شماره افزایشی برای fencing و تفکیک نسل‌ها.
- status: provisioning/active/draining/ended/failed/revoked.
- created_at, activated_at, ended_at, failure_code.
- idempotency_key یا operation reference برای جلوگیری از Assignment تکراری.

قیود:
- FK ترکیبی (worker_id, account_id) به workers(id, account_id)، تا Account تخصیص با Account واقعی Worker برابر باشد.
- UNIQUE(subscription_id, generation).
- Partial UNIQUE روی subscription_id فقط برای status='active'.
- ended_at فقط در وضعیت نهایی مقدار می‌گیرد؛ در draining مقدار نمی‌گیرد.
- انتقال وضعیت فقط مطابق ماشین حالت مصوب مجاز است.

### 3.5 ظرفیت و اندازه‌گیری

| جدول | روابط | قید/نکته |
|---|---|---|
| capacity_pools | Pool در scope یک Account یا Worker | دقیقاً یکی از account_id/worker_id؛ accounting_mode و measurement_kind immutable |
| capacity_reservations | دقیقاً N:1 به Assignment و اختیاری به decision | UNIQUE(assignment_id)، idempotency_key یکتا |
| capacity_reservation_items | N:1 به reservation و pool | UNIQUE(reservation_id, capacity_pool_id)؛ reserved_amount مثبت |
| capacity_report_inbox | ورودی خام گزارش؛ Pool برای گزارش اثرگذار اجباری | idempotency_key + payload_hash؛ received/applied/rejected |
| capacity_observations | تاریخچه اندازه‌گیری؛ Pool برای اثر بر شمارنده لازم | source/sequence/epoch/confidence؛ غیرقابل بازنویسی |

**قرارداد Capacity Pool:**
- accounting_mode: فقط measured یا commitment.
- measurement_kind: فقط cumulative، delta یا gauge.
- هر دو پس از ایجاد Pool تغییرناپذیرند.
- measured: occupied = consumed + reserved و committed_amount باید صفر باشد.
- commitment: occupied = committed + reserved و consumed_amount باید صفر باشد.
- operational_limit=NULL رزرو جدید را مسدود می‌کند.
- ظرفیت‌ها فقط در واحد سازگار با همان Pool مقایسه می‌شوند.

**قواعد Reservation و Pool:**
- Reservation دارای assignment_id و subscription_id است و FK ترکیبی آن به Assignment، یکسان‌بودن Subscription را تضمین می‌کند.
- هر Assignment حداکثر یک Reservation اصلی دارد؛ Failover با Assignment مقصد جدید، Reservation مستقل جدید می‌سازد.
- Pool قلم باید متعلق به Worker همان Assignment یا Account والد آن باشد؛ این قید با Trigger یا مسیر تراکنشی همراه با FKهای واقعی enforce می‌شود.
- واحد در Pool مرجع است و در Reservation Item تکرار نمی‌شود.
- Reservation و Lease حجم مشتری دو مفهوم جدا هستند.

**قواعد Observation:**
- Observation برای health عمومی می‌تواند بدون Pool ثبت شود؛ اگر قرار است Pool counter تغییر کند، capacity_pool_id اجباری است.
- scope با FKهای صریح account_id، worker_id و assignment_id نمایش داده می‌شود و CHECK دقیقاً یک scope را می‌پذیرد.
- برای آزادسازی measured، scope باید Assignment باشد و Pool همان Assignment/Worker یا Account والد را پوشش دهد.
- measurement_epoch و sequence_number از پذیرش گزارش قدیمی در شمارنده نسل جدید جلوگیری می‌کنند.
- cumulative با delta آخرین مقدار همان Pool/Assignment/Epoch محاسبه می‌شود؛ delta با source_event_id فقط یک بار اعمال می‌شود؛ gauge مقدار قبلی را جایگزین می‌کند.
- Inbox و Observation یکی نیستند: Inbox ورودی خام و نتیجه پردازش است؛ Observation داده معتبر اندازه‌گیری‌شده است.

## 4. سه زنجیره نهایی با cardinality

### زنجیره A — مصرف مشتری

users 1:N orders 1:N order_items 0..1 subscriptions.

subscriptions 1:N worker_assignments.

subscriptions 1:N quota_leases و worker_assignments 1:N quota_leases.

quota_leases 1:N usage_batches.

هر Usage Batch دقیقاً به یک Subscription، یک Assignment و یک Quota Lease تعلق دارد. این سه ارتباط باید با FK ترکیبی به یکدیگر مقید شوند.

### زنجیره B — ظرفیت زیرساخت

worker_assignments 1:0..1 capacity_reservations.

capacity_reservations 1:N capacity_reservation_items.

capacity_pools 1:N capacity_reservation_items.

هر Reservation به یک Assignment تعلق دارد و می‌تواند چند Pool را رزرو کند. یک Pool در طول زمان می‌تواند در Reservationهای متعدد مشارکت داشته باشد.

### زنجیره C — اندازه‌گیری ظرفیت

capacity_pools 1:N capacity_report_inbox.

worker_assignments 0..1:N capacity_report_inbox.

capacity_report_inbox 1:0..1 capacity_observations.

capacity_pools 0..1:N capacity_observations.

هر Inbox پس از اعتبارسنجی حداکثر یک Observation ایجاد می‌کند. گزارش ردشده Observation تولید نمی‌کند. replay همان گزارش اثر دوم ندارد.

## 5. قیود و Indexهای الزامی در DDL

| موجودیت | قید |
|---|---|
| user_identities | UNIQUE(provider, provider_user_id) |
| role_permissions | PRIMARY KEY(role_id, permission_id) |
| wallets | UNIQUE(user_id, currency_code) |
| products | UNIQUE(code) |
| product_versions | UNIQUE(product_id, version_number) |
| orders | UNIQUE(order_number)، idempotency با scope مشتری |
| subscriptions | UNIQUE(order_item_id) |
| worker_assignments | UNIQUE(subscription_id, generation) |
| worker_assignments | Partial UNIQUE(subscription_id) WHERE status='active' |
| quota_leases | UNIQUE(id, subscription_id, assignment_id) |
| usage_batches | UNIQUE(idempotency_key)؛ UNIQUE(lease_id, sequence_number) با دامنه دقیق |
| capacity_pools | Partial UNIQUE(account_id, resource_type) و Partial UNIQUE(worker_id, resource_type) |
| capacity_reservations | UNIQUE(assignment_id)، UNIQUE(idempotency_key)، UNIQUE(decision_id) |
| capacity_reservation_items | UNIQUE(reservation_id, capacity_pool_id) |
| capacity_report_inbox | پیشنهاد: UNIQUE(source, idempotency_key) |
| capacity_observations | کلید یکتا متناسب با measurement_kind و source event |

Partial Indexها و composite FKها باید بعد از ایجاد جدول‌های پایه و کلیدهای candidate ساخته شوند. FKهای تاریخی از RESTRICT یا NO ACTION استفاده می‌کنند؛ CASCADE DELETE ممنوع است.

## 6. مواردی که پیش از DDL باید دقیق شوند

این موارد تصمیم معماری جدید نیستند؛ جزئیات SQL هستند که نباید بدون طراحی و آزمون حدس زده شوند:

1. **ارتباط Wallet و Ledger Account:** افزودن FK صریح و UNIQUE؛ پیشنهاد اولیه ledger_accounts.wallet_id UNIQUE NULL برای حساب اختصاصی کیف پول و NULL برای حساب‌های سیستمی.
2. **ارجاع مالی به Order و Refund:** ستون‌های FK صریح یا جدول واسط؛ reference_type/reference_id فقط برای شرح عمومی و نه تضمین referential integrity.
3. **دامنه idempotency گزارش ظرفیت:** مشخص‌کردن اینکه کلید در کل سامانه یکتا است یا به ازای source؛ پیشنهاد UNIQUE(source, idempotency_key).
4. **یک Observation برای هر Inbox:** capacity_observations.inbox_id UNIQUE NOT NULL برای Observationهای ساخته‌شده از Inbox؛ Observationهای داخلی/مهاجرتی باید مسیر جدا و مشخص داشته باشند.
5. **قید Pool و Assignment:** Trigger باید تضمین کند Pool Worker-level متعلق به Worker همان Assignment است یا Pool Account-level متعلق به Account والد آن Worker.
6. **نگاشت resource_type به شمارنده:** برای هر نوع منبع مشخص شود Observation کدام مقدار Pool را به‌روزرسانی می‌کند؛ gauge نباید بدون تعریف semantics به consumed/reserved جمع شود.
7. **کلید ترتیب usage batch:** مشخص شود sequence در سطح Lease است یا Assignment؛ باید با retry، Lease جدید در Failover و گزارش دیررس سازگار باشد.
8. **محدوده حذف/نگهداری داده:** سیاست retention برای Inbox، batchهای ACKشده و Observationها پیش از پاک‌سازی production تعیین شود.

## 7. ترتیب ساخت Schema و Migration

1. هویت: users, user_identities, roles, permissions, role_permissions, user_roles.
2. زیرساخت پایه: cloudflare_accounts, workers.
3. مالی: wallets, ledger_accounts, ledger_transactions, ledger_entries, deposit_requests, financial_adjustments.
4. فروش: products, product_versions, orders, order_items.
5. اشتراک و مصرف: subscriptions, subscription_credentials, worker_assignments, quota_leases, usage_batches.
6. تصمیم انتخاب: worker_selection_decisions, worker_selection_candidates.
7. ظرفیت: capacity_pools, capacity_reservations, capacity_reservation_items.
8. دریافت و تاریخچه اندازه‌گیری: capacity_report_inbox, capacity_observations.
9. outbox_events, audit_logs و جداول idempotency در جایگاه متناسب با FKهای واقعی.
10. Indexها، Triggerها و آزمون‌های invariants.

این ترتیب باید با ERD و FKهای واقعی نهایی تطبیق داده شود؛ جداولی که به هم ارجاع دارند باید در ترتیب ساخت مناسب قرار گیرند یا FKها در migration تکمیلی اضافه شوند.

## 8. مرز D1 و Durable Objects

D1 مرجع حقیقت برای کاربران، مالی، سفارش، اشتراک، Assignment، Lease، رزرو ظرفیت، Inbox و Observation است.

Durable Objects با SQLite برای صف پایدار گزارش مصرف مشتری تصویب شده‌اند؛ داده صف محلی DO جایگزین usage_batches در D1 نیست. هر batch ابتدا در DO پایدار می‌شود، سپس به D1 فرستاده می‌شود و فقط پس از ACK معتبر از صف حذف می‌شود.

برای گزارش ظرفیت، capacity_report_inbox در D1 مسیر ورودی مصوب است. استفاده از DO برای صف ظرفیت تصمیم جداگانه و هنوز تصویب‌نشده است.

## 9. وضعیت و گام بعد

- ERD مفهومی و cardinalityها در این سند گردآوری شده‌اند.
- قرارداد ستون‌ها و قیود چهار جدول `cloudflare_accounts`، `workers`، `worker_assignments` و `capacity_pools` در سند [infrastructure-schema-contract.fa.md](./infrastructure-schema-contract.fa.md) ثبت شده است.
- تفکیک منابع قابل رزرو از شاخص‌های پایشی و معیارهای ورود به Registry در سند [resource-registry.fa.md](./resource-registry.fa.md) ثبت شده است.
- فهرست منابع واقعی قابل رزرو، mapping هر metric به شمارنده Pool، روابط مالی، دامنه Idempotency و ترتیب گزارش Usage هنوز باید نهایی شوند.
- هنوز SQL DDL، Migration، تست D1 یا استقرار Cloudflare در این مرحله ایجاد نشده است.

**گام بعد:** تثبیت قرارداد `capacity_reservations` و `capacity_reservation_items` با FKهای واقعی به Assignment و Pool، کنترل سازگاری Scope و چرخه release؛ سپس طراحی Inbox و Observation و در نهایت DDL و آزمون D1.


## 10. تکمیل مصوب ممیزی ظرفیت: دفتر رویداد حسابداری و stream اندازه‌گیری

### 10.1 جدول جدید capacity_accounting_events

به ERD ظرفیت، جدول append-only زیر اضافه می‌شود:

`capacity_accounting_events`

روابط:
- هر Event دقیقاً به یک `capacity_pool` تعلق دارد.
- Event می‌تواند به یک Reservation و Reservation Item مرتبط باشد.
- Event مصرف یا اصلاح مصرف باید به Assignment و Observation معتبر منتسب باشد.
- رویدادهای reserve/commit/release می‌توانند Observation نداشته باشند.
- `idempotency_key` از اعمال مجدد اثر حسابداری جلوگیری می‌کند.
- رویدادها حذف یا بازنویسی نمی‌شوند؛ اصلاح با رویداد جدید ثبت می‌شود.

فیلدهای منطقی: `id`, `capacity_pool_id`, `reservation_id`, `reservation_item_id`, `assignment_id`, `observation_id`, `event_type`, `accounting_mode`, `amount`, `unit`, `idempotency_key`, `occurred_at`, `recorded_at`, `metadata_json`.

`capacity_pools` شمارنده‌های جاری را به‌عنوان projection قابل بازسازی از Accounting Events نگه می‌دارد؛ DDL باید مسیر reconciliation و تشخیص اختلاف را پشتیبانی کند.

### 10.2 روابط Inbox و Observation

- `capacity_report_inbox` می‌تواند گزارش خام بدون Pool را نیز نگه دارد.
- `capacity_observations.inbox_id` یکتا است؛ هر Inbox حداکثر یک Observation نرمال‌شده دارد.
- Observation از نوع `telemetry_only` فاقد Pool است.
- Observation از نوع `capacity_accounting` دارای Pool و Assignment معتبر است.
- Accounting Event اثرگذار بر Pool در صورت نیاز به Observation، به همان Observation ارجاع می‌دهد.

### 10.3 دامنه Measurement Stream

Epoch و Sequence در محدوده stream مستقل تعریف می‌شوند:

`assignment_id + capacity_pool_id + source + source_instance_id + metric_type + stream_id`

کلید Sequence باید metric و stream را شامل شود. برای Delta، `source_event_id` پایدار در دامنه source و source_instance یکتا است. گزارش دیررس به stream و Epoch تاریخی خود متصل می‌ماند و به Assignment جدید منتقل نمی‌شود.

### 10.4 ترتیب ساخت Schema به‌روزشده

1. جداول هویت و دسترسی.
2. `cloudflare_accounts` و `workers`.
3. جداول مالی.
4. جداول فروش و اشتراک.
5. `worker_assignments` و `quota_leases` و `usage_batches`.
6. تصمیم انتخاب Worker.
7. `capacity_pools`.
8. `capacity_reservations` و `capacity_reservation_items`.
9. `capacity_report_inbox`.
10. `capacity_observations`.
11. `capacity_accounting_events`.
12. Indexها، Triggerها، Audit و آزمون invariants.

ترتیب نهایی migration باید با FKهای واقعی و چرخه ایجاد رکوردها تطبیق داده شود؛ در صورت نیاز FKهای چرخه‌ای با migration تکمیلی اضافه شوند.

## 11. وضعیت ممیزی

- دفتر رویداد حسابداری ظرفیت به ERD اضافه شد.
- جدایی Inbox، Observation و Accounting Event ثبت شد.
- Epoch/Sequence در سطح stream مستقل تعریف شد.
- measured و commitment دو مسیر حسابداری مستقل‌اند.
- هنوز DDL، Migration یا تست D1 اجرا نشده است.


## 12. تکمیل ERD: مدل بردار تغییرات Accounting Event

`capacity_accounting_events` به‌عنوان دفتر تغییرات append-only ظرفیت، رابطه‌های زیر را دارد:

- N:1 با `capacity_pools`؛ هر Event دقیقاً یک Pool را تغییر می‌دهد.
- N:0..1 با `capacity_reservations` و `capacity_reservation_items`؛ Eventهای reserve/commit/consume/release به Item مربوط متصل می‌شوند.
- N:0..1 با `worker_assignments`؛ Eventهای مصرف باید Assignment دقیق داشته باشند.
- N:0..1 با `capacity_observations`؛ Eventهای مبتنی بر اندازه‌گیری به Observation معتبر وصل می‌شوند.
- self-reference اختیاری از `reverses_event_id` برای reversal کامل.

هر Event پنج delta علامت‌دار دارد: reserved، consumed، committed، released و overage. سه delta نخست Projection شمارنده‌های Pool را تغییر می‌دهند؛ دو delta آخر فقط Projection تاریخی Reservation Item را تغییر می‌دهند.

در measured، delta_committed صفر و در commitment، delta_consumed صفر است. Event late_adjustment پس از آزادسازی Item، consumed و overage را افزایش می‌دهد و released/reserved قبلی را تغییر نمی‌دهد.

### 12.1 قاعده اتمیک

ثبت Event، اعمال deltaها بر Pool و Item، افزایش version Pool و ثبت وضعیت پردازش Observation/Inbox باید در یک D1 batch انجام شوند. اگر هر Statement شکست خورد، کل batch باید rollback شود.

### 12.2 منبع حقیقت و بازسازی

Accounting Events دفتر تغییرات تاریخی‌اند. شمارنده‌های Pool و مقادیر تجمیعی Item، Projectionهای جاری هستند و باید از Eventها قابل بازسازی باشند. Reconciliation اختلاف را ثبت می‌کند؛ حق بازنویسی Eventهای قبلی را ندارد.

### 12.3 ترتیب ساخت

به دلیل FKها، `capacity_accounting_events` پس از `capacity_pools`، `capacity_reservations`، `capacity_reservation_items` و `capacity_observations` ساخته می‌شود؛ چرخه‌های احتمالی FK باید با migration تکمیلی کنترل شوند.

## 13. وضعیت

- مدل delta و روابط دفتر رویداد ظرفیت به ERD اضافه شد.
- late adjustment و جدایی measured/commitment در روابط و Projectionها منعکس شد.
- این سند هنوز ERD مفهومی است و SQL اجرایی محسوب نمی‌شود.
