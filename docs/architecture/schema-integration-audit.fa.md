# ممیزی یکپارچه‌سازی Schema زیرساخت و تجارت VIRAN

**وضعیت: گزارش ممیزی؛ تصمیم معماری تازه‌ای تصویب نمی‌کند.**  
**شاخه: develop**  
**مبنای بررسی:** نسخه‌های فعلی قرارداد تجارت/اشتراک، قرارداد زیرساخت، ERD و DDL یکپارچه ظرفیت.

## 1. نتیجه اجرایی

DDL موجود یک زیرمجموعه قابل‌آزمون از دامنه زیرساخت و ظرفیت است، نه Schema نهایی VIRAN. جدول `subscriptions` در آن صرفاً Anchor موقت است و نباید در Migration نهایی به‌عنوان جدول کامل اشتراک استفاده شود.

پیش از ساخت Migration نهایی باید جدول‌های هویت، فروش، مالی، اشتراک و مصرف با زیرساخت ادغام شوند؛ سپس FKها و Triggerها روی Schema واحد بازبینی شوند. هیچ Migration یا اجرای D1 در این مرحله مجاز/انجام‌شده تلقی نمی‌شود.

## 2. تفاوت‌های قطعی که باید هنگام ادغام حل شوند

### 2.1 جدول subscriptions

نسخه موقت DDL فعلی شامل این فیلدهاست:
- `id`, `status`, `quota_bytes`, `used_bytes`, `reserved_bytes`
- `starts_at`, `expires_at`, `activated_at`, `ended_at`
- `created_at`, `updated_at`

قرارداد تجارت/اشتراک علاوه بر آن‌ها این دو ارتباط را الزامی می‌داند:
- `customer_user_id` به `users(id)`
- `order_item_id` به `order_items(id)` با `UNIQUE(order_item_id)`

اقدام ادغام:
1. جدول موقت `subscriptions` حذف و با تعریف کامل دامنه Commerce جایگزین شود؛ دو جدول موازی با نام یکسان ساخته نشود.
2. FKهای Customer و Order Item با `ON DELETE RESTRICT` تعریف شوند.
3. وضعیت‌ها و محدودیت‌های عددی فعلی حفظ و با قواعد Commerce تطبیق داده شوند.
4. `current_assignment_id` اضافه نشود؛ Assignment فعال از `worker_assignments` استخراج شود.
5. `duration_seconds` در صورت باقی‌ماندن snapshot immutable در `order_items` تکرار نشود؛ زمان مؤثر اشتراک در `starts_at` و `expires_at` ثبت شود.

### 2.2 Assignment و ارتباطات مصرف

DDL فعلی `worker_assignments` به `subscriptions` متصل است و کلیدهای لازم برای FK ترکیبی را دارد. هنگام ادغام باید این قیود بدون تضعیف حفظ شوند:
- `UNIQUE(id, subscription_id)`
- `UNIQUE(id, worker_id, account_id)`
- `UNIQUE(subscription_id, generation)`
- فقط یک Assignment فعال برای هر Subscription

جداول `quota_leases` و `usage_batches` هنوز در DDL یکپارچه ظرفیت وجود ندارند. در Schema نهایی:
- هر Lease دقیقاً به یک Subscription و یک Assignment تعلق گیرد.
- FK ترکیبی Lease به همان زوج Subscription/Assignment متصل شود.
- Usage Batch با FK ترکیبی به Lease، Subscription و Assignment متصل شود.
- گزارش دیررس Assignment قدیمی از نظر تاریخی پذیرفته شود، اما این رابطه مجوز ترافیک جدید نباشد.

### 2.3 Capacity Reservation و Item

DDL فعلی:
- هر Reservation دقیقاً یک Assignment دارد و `UNIQUE(assignment_id)` را enforce می‌کند.
- هر Reservation می‌تواند چند Item برای Poolهای مختلف داشته باشد.
- `capacity_reservation_items.requested_amount` مقدار درخواست‌شده اولیه را نگه می‌دارد؛ Projectionهای رویدادی مقادیر باقی‌مانده، مصرف‌شده، آزادشده و اضافه‌مصرف را جدا می‌کنند.
- واحد از Pool خوانده می‌شود و در Item تکرار نمی‌شود.

قرارداد مفهومی قدیمی‌تر، نام `reserved_amount` و `unit` را برای Item به‌کار برده است. پیش از Migration نهایی باید واژگان اسناد یکسان شوند: مقدار درخواست‌شده اولیه با مقدار رزرو باقی‌مانده یکی نیست؛ واحد مرجع Pool است. این گزارش نام ستون DDL را بدون تصمیم هماهنگ‌کننده تغییر نمی‌دهد.

### 2.4 تصمیم انتخاب Worker

DDL فعلی رابطه را از سمت Reservation با `decision_id` یکتا نگه می‌دارد. ERD مفهومی در بعضی بخش‌ها `reservation_id` را در Decision توصیف می‌کند. در ادغام باید یک رابطه canonical انتخاب شود؛ دو FK مستقل و قابل‌ناسازگاری ساخته نشود. الگوی فعلی Reservation → Decision از نظر FK کافی است، مگر اینکه نیاز عملیاتی مستندی برای جهت معکوس وجود داشته باشد.

### 2.5 Inbox، Observation و Accounting Events

این سه لایه باید جدا بمانند:
- Inbox: ورودی خام، حتی اگر malformed یا فاقد Pool باشد.
- Observation: داده نرمال‌شده و معتبر؛ حداکثر یک Observation برای هر Inbox.
- Accounting Event: دفتر تغییرات append-only که Projectionهای Pool و Item را اتمیک تغییر می‌دهد.

در ادغام باید provenance شامل source، source instance، epoch، stream، sequence و idempotency حفظ شود. Observationهای telemetry-only نباید شمارنده Pool را تغییر دهند.

## 3. ترتیب ادغام پیشنهادی

1. هویت و دسترسی: `users`, `user_identities`, `roles`, `permissions`, `user_roles`.
2. زیرساخت پایه: `cloudflare_accounts`, `workers`.
3. مالی: Wallet، Ledger و درخواست‌های پرداخت/اصلاح.
4. فروش: `products`, `product_versions`, `orders`, `order_items`.
5. اشتراک و مصرف: `subscriptions`, `subscription_credentials`, `worker_assignments`, `quota_leases`, `usage_batches`.
6. انتخاب Worker: `worker_selection_decisions`, `worker_selection_candidates`.
7. ظرفیت: `capacity_pools`, `capacity_reservations`, `capacity_reservation_items`.
8. دریافت و اندازه‌گیری: `capacity_report_inbox`, `capacity_observations`.
9. دفتر رویداد: `capacity_accounting_events`.
10. Outbox، Audit، idempotency و سپس Indexها/Triggerها در ترتیب سازگار با FKها.

ترتیب دقیق Migration باید بعد از حل FKهای چرخه‌ای و ساخت تمام candidate keyها تعیین شود.

## 4. آزمون‌های انجام‌شده و مرز اعتبار

آخرین CI روی Commit `84c68fcdb0cbbc98af411d98b8c04f2d58a99395` موفق شده است:
- آزمون Event fragment: 12/12.
- آزمون DDL یکپارچه ظرفیت: 15/15.
- آزمون رقابت دو نویسنده SQLite مستقل: موفق؛ تراکنش دوم پس از commit اول، به علت headroom ناکافی رد شده است.

این آزمون، قفل‌گذاری و Triggerهای SQLite را در فایل محلی آزمایش می‌کند. این نتیجه اثبات رفتار Cloudflare D1 در محیط واقعی نیست و جای آزمون روی D1 آزمایشی را نمی‌گیرد.

## 5. موانع پیش از Migration نهایی

- تکمیل Schema هویت، مالی، فروش و اشتراک در یک DDL واحد.
- تعیین قرارداد نهایی ستون‌های Reservation Item و هماهنگ‌سازی نام‌ها در اسناد.
- تثبیت رابطه canonical بین Selection Decision و Reservation.
- ادغام FKهای ترکیبی Lease و Usage Batch.
- تکمیل audit/reconciliation و سیاست retention.
- آزمون‌های کلیدی روی D1 آزمایشی: FK، Trigger، batch rollback، رقابت رزرو، حدود INTEGER، رفتار `STRICT` و restore.
- بازسازی Projectionها از Eventها و مقایسه با شمارنده‌های ذخیره‌شده.

**نتیجه:** DDL ظرفیت برای ادامه توسعه و آزمون SQLite مناسب است، اما هنوز Schema نهایی یا Migration قابل‌اعمال نیست.
