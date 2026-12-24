# ممیزی اتصال مالی، فروش و اشتراک VIRAN

**وضعیت:** گزارش ممیزی و قرارداد ادغام پیشنهادی؛ بدون تغییر تصمیم‌های تجاری تأییدشده  
**شاخه:** develop  
**تاریخ:** 2026-12-04  
**دامنه:** تطبیق DDL هسته، دفترکل مالی، سفارش/اشتراک، پرداخت از کیف پول، بازپرداخت و Outbox

## 1. نتیجه اجرایی

ادغام مستقیم DDL مالی با DDL هسته در وضعیت فعلی مجاز نیست. دو فایل هنوز دو Draft مستقل هستند و اتصال مالی به سفارش‌ها و Outbox تکمیل نشده است.

- DDL هسته شامل هویت، محصول، سفارش، آیتم سفارش، اشتراک، Credential، Worker، Lease، Usage و ظرفیت است.
- DDL مالی شامل حساب‌های دفترکل، کیف پول، درخواست واریز، سند مالی، Entry، اصلاح مالی و Audit است.
- DDL هسته هنوز `audit_logs` و `outbox_events` ندارد؛ جدول Audit در DDL مالی موجود است. در Schema نهایی فقط یک Audit canonical ساخته شود.
- DDL مالی هنوز FK و workflow کامل برای `orders`، خرید، refund و Outbox ندارد.
- DDL هسته نباید با ساخت دوباره جدول `subscriptions` یا جایگزینی تعریف کامل آن تضعیف شود.

**نتیجه:** ابتدا قراردادهای مالی و تجاری باید با هم سازگار شوند؛ سپس یک DDL یکپارچه تازه ساخته شود. ادغام کپی/چسباندن دو فایل فعلی قابل قبول نیست.

## 2. ممیزی اتصال‌های اصلی

### 2.1 هویت و کیف پول

- `wallets.user_id` باید به همان `users(id)` هسته متصل بماند.
- هر کاربر در MVP حداکثر یک Wallet برای ارز IRR دارد.
- هر Wallet دقیقاً یک Ledger Liability Account با همان owner و currency دارد.
- حساب‌های سیستمی owner ندارند و با کد یکتای پایدار Seed می‌شوند.
- FKها باید `ON DELETE RESTRICT` باشند؛ حذف کاربر، Wallet یا سند مالی نباید تاریخچه را حذف کند.

### 2.2 واریز

- `deposit_requests` به کاربر و Wallet هسته متصل می‌شود.
- درخواست ارسال‌شده یا در حال بررسی موجودی قابل‌خرج ایجاد نمی‌کند.
- تأیید باید با یک `deposit_credit` متوازن انجام شود.
- مبلغ خالص افزایش Wallet باید دقیقاً برابر مبلغ درخواست باشد؛ وجود چند Entry یا Entry متضاد نباید امکان شارژ بیش از مبلغ را ایجاد کند.
- فقط یک سند `deposit_credit` برای هر مرجع `deposit_request` مجاز است.
- actor و زمان بررسی باید با actor و زمان سند تأیید سازگار باشند.

### 2.3 خرید از کیف پول

قرارداد تجاری تأییدشده:
- Order و Order Item قبل از پرداخت ایجاد می‌شوند.
- برداشت Wallet و ثبت سند `purchase_debit` باید در یک عملیات اتمیک با transition سفارش و درج Outbox انجام شود.
- بدهکار: بدهی کیف پول مشتری.
- بستانکار: حساب تعهد/درآمد انتقالی خدمت؛ درآمد نهایی و شناسایی آن نباید بدون سیاست حسابداری فرض شود.
- سفارش و تراکنش باید با شناسه مرجع متقابل قابل تطبیق باشند.
- برای هر Order حداکثر یک برداشت موفق اولیه مجاز است.
- تکرار idempotent باید نتیجه قبلی را بازگرداند؛ همان کلید با payload متفاوت conflict است.

موانع فعلی:
- DDL مالی هنوز FK به `orders` ندارد.
- نوع `purchase_debit` هنوز مرجع سفارش اجباری یا قید یکتای اختصاصی ندارد.
- Outbox در DDL هسته وجود ندارد.
- الگوی draft/post فعلی برای SQLite قابل‌آزمون است، اما قرارداد D1 batch و guarded write هنوز اثبات نشده است.

### 2.4 بازپرداخت

قرارداد تجاری تأییدشده:
- بازپرداخت provisioning failure فقط پس از اثبات قطعی عدم ایجاد سرویس انجام می‌شود.
- timeout مبهم Cloudflare به‌تنهایی مجوز refund نیست؛ ابتدا reconciliation.
- refund به کیف پول، سند جبرانی جداگانه است و نباید سند قبلی را تغییر دهد.
- هر refund به Order و تراکنش پرداخت اصلی ارجاع می‌دهد.
- جمع refundها نباید از مبلغ قابل‌استرداد پرداخت اصلی تجاوز کند.
- برای provisioning failure در MVP، بازپرداخت کل مبلغ سفارش است؛ refund جزئی خارج از MVP است.
- Order فقط پس از ثبت قطعی سند refund به `refunded` می‌رود.

موانع فعلی:
- DDL مالی جدول Refund/Refund Allocation ندارد.
- رابطه اجباری refund به Order و purchase transaction هنوز تعریف نشده است.
- قید aggregate برای جلوگیری از بازپرداخت بیش از مبلغ پرداخت‌شده هنوز طراحی و آزمون نشده است.

### 2.5 Audit و Outbox

- یک جدول `audit_logs` canonical در Schema نهایی وجود داشته باشد؛ مالکیت منطقی آن دامنه Platform است و همه دامنه‌ها از آن استفاده کنند.
- Audit باید actor، action، target، reason و metadata غیرحساس را ثبت کند؛ secret، token و داده بانکی خام ممنوع.
- `outbox_events` در همان تراکنش پرداخت سفارش درج شود.
- پردازش Outbox خارج از تراکنش D1 و با idempotency انجام می‌شود.
- رویداد فقط پس از ACK/نتیجه قطعی به وضعیت نهایی می‌رود؛ timeout خارجی نیازمند reconciliation است.
- Outbox نباید با اجرای مستقیم Cloudflare API داخل تراکنش دیتابیس جایگزین شود.

## 3. اصلاحات اخیر در Draft مالی

در `financial-ledger-schema.draft.sql` کنترل Posting سخت‌گیرانه‌تر شد:

1. خالص تغییر کیف پول در سند `deposit_credit` باید دقیقاً برابر مبلغ درخواست باشد.
2. Entryهای مخالف یا اثر بر کیف پول‌های دیگر در سند واریز رد می‌شوند.
3. سند `wallet_adjustment` باید به همان رکورد اصلاح از طریق reference متصل باشد.
4. خالص تغییر کیف پول در اصلاح باید دقیقاً با مبلغ و جهت اصلاح برابر باشد؛ Entry متضاد در حساب کیف پول رد می‌شود.

آزمون‌های منفی مربوط به over-credit واریز و اصلاح با جهت متضاد اضافه شدند. CI پس از این تغییر موفق شد: 12 آزمون ظرفیت، 15 آزمون زیرساخت، 7 آزمون هسته و 14 آزمون مالی؛ مجموع 48 آزمون SQLite. این نتیجه رفتار D1 را اثبات نمی‌کند.

## 4. قرارداد پیشنهادی Schema نهایی

### دامنه مالی
- `ledger_accounts`
- `wallets`
- `ledger_transactions`
- `ledger_entries`
- `deposit_requests`
- `financial_adjustments`
- `refunds` یا `refund_allocations` (پس از طراحی رابطه پرداخت اصلی)
- `audit_logs` canonical

### دامنه تجاری
- حفظ `orders` و `order_items` فعلی.
- افزودن FK/مرجع مالی روشن، بدون ایجاد FK دوری غیرضروری.
- `purchase_debit` باید reference اجباری به Order داشته باشد.
- refund باید به Order، پرداخت اصلی و سند مالی refund متصل باشد.
- قید یکتا برای برداشت اولیه هر Order و قید idempotency مستقل حفظ شود.

### Outbox
حداقل فیلدهای پیشنهادی:
- `id`, `event_type`, `aggregate_type`, `aggregate_id`
- `idempotency_key` یکتا
- `payload_json` با اعتبارسنجی JSON و بدون secret
- `status`: pending, processing, delivered, retry, dead
- `attempt_count`, `available_at`, `locked_until`
- `created_at`, `delivered_at`, `last_error_code`

قواعد lease/claim، retry/backoff، dead-letter، reconciliation و جلوگیری از پردازش هم‌زمان باید قبل از DDL نهایی مشخص شوند.

## 5. ترتیب کار بعدی

1. تثبیت قرارداد Posting برای خرید و اتصال `purchase_debit` به Order.
2. طراحی Refund و محدودیت جمع بازپرداخت در برابر پرداخت اصلی.
3. طراحی Outbox و الگوی امن claim/retry/reconciliation.
4. ساخت یک فایل تازه `core-platform-schema.integrated.draft.sql` با یک نسخه از هر جدول؛ فایل‌های فعلی به‌عنوان Draftهای مرجع حفظ شوند.
5. ساخت تست یکپارچه از صفر: deposit، خرید، retry، duplicate callback، refund، provisioning failure، ambiguous timeout و outbox recovery.
6. آزمون SQLite چند اتصال و سپس آزمون D1 آزمایشی.
7. فقط پس از بازبینی و تأیید کاربر، طراحی Migration نسخه‌بندی‌شده.

## 6. مواردی که هنوز تصمیم کاربر نمی‌خواهند

موارد زیر از تصمیم‌های قبلی کاربر تبعیت می‌کنند و نباید دوباره از او پرسیده شوند:
- ذخیره ریال صحیح، نمایش تومان.
- دفترکل دوطرفه و append-only.
- اصلاح مستقیم کیف پول توسط نقش مالی با دلیل و Audit؛ تأیید دوم در MVP لازم نیست.
- خرید از Wallet.
- retry provisioning تا 24 ساعت؛ بازپرداخت کامل فقط پس از شکست قطعی و reconciliation نتیجه مبهم.
- یک اشتراک مستقل برای هر خرید؛ اشتراک‌های قبلی ادغام یا تمدید خودکار نمی‌شوند.

## 7. مرز اعتبار

این سند گزارش ممیزی و طرح کار است. هیچ‌یک از موارد زیر را ادعا نمی‌کند:
- اجرای D1 یا Migration.
- صحت رفتار هم‌زمانی در Cloudflare D1.
- آمادگی Production.
- تأیید سیاست حسابداری/مالیاتی بیرونی.


## 8. نتیجه مرحله ادغام پس از تأیید کاربر

قرارداد خرید، Refund کامل و Outbox در تاریخ 2026-12-04 تأیید شد و Draft یکپارچه تازه ساخته شد:

- `docs/sql/core-platform-schema.integrated.draft.sql`
- `docs/sql/test_integrated_financial_commerce_schema.py`

در نسخه فعلی، Outbox Event به‌صورت خودکار با Trigger انتقال Order از `pending_payment` به `paid` ساخته می‌شود؛ در نتیجه سرویس فقط Posting خرید و انتقال وضعیت Order را در D1 Batch اجرا می‌کند و نباید Event دوم بسازد. Refund کامل با جدول مستقل و Triggerهای تطبیق سند اصلی، مبلغ، Wallet و وضعیت قطعی عدم Provisioning کنترل می‌شود. State transition guard برای Order، Refund و Outbox اضافه شده است.

CI Run #39 موفق شد:
- ظرفیت و Event accounting: 12 تست
- زیرساخت و ظرفیت: 15 تست
- هسته پلتفرم: 7 تست
- دفترکل مالی: 14 تست
- ادغام مالی/تجاری: 20 تست
- جمع: 68/68 تست SQLite

**محدودیت:** این نتیجه اثبات سازگاری با SQLite در CI است، نه اثبات رفتار Cloudflare D1. آزمون D1، D1 Batch rollback، رقابت Claim چند مصرف‌کننده و Migration هنوز انجام نشده‌اند. هیچ Production DB تغییر نکرده است.


## تکمیل ممیزی: جلوگیری از بازپرداخت پس از معکوس‌سازی خرید

در بازبینی یکپارچه مشخص شد که صرفاً posted بودن سند خرید برای مجاز دانستن Refund کافی نیست؛ ممکن است همان سند خرید قبلاً با یک سند Reversal کامل خنثی شده باشد.

اصلاح انجام‌شده در `core-platform-schema.integrated.draft.sql`:
- تأیید Refund رد می‌شود اگر برای سند خرید اصلی، سند Reversal با وضعیت `posted` وجود داشته باشد.
- Posting سند `refund_credit` همین شرط را دوباره بررسی می‌کند تا اگر بین تأیید Refund و Posting، سند خرید معکوس شد، پرداخت تکراری انجام نشود.
- آزمون جدید `test_refund_is_blocked_after_original_purchase_was_reversed` این مسیر را پوشش می‌دهد.

تکمیل ایمنی دوطرفه:
- اگر خرید اصلی قبلاً معکوس شده باشد، Refund قابل تأیید یا Posting نیست.
- اگر Refund تأیید شده باشد، Reversal سند خرید اصلی قابل Posting نیست.
- این دو مسیر با آزمون‌های مستقل پوشش داده شده‌اند تا دو سند جبرانی متضاد هم‌زمان برای یک خرید ثبت نشوند.

CI نهایی پس از اصلاح fixture آزمون: 70 آزمون SQLite موفق. این نتیجه فقط SQLite را پوشش می‌دهد و جایگزین آزمون D1 نیست.


## بررسی سازگاری D1 (پیش از اجرای واقعی)

مستندات رسمی Cloudflare در 2026-12-05 بررسی شد:
- `env.DB.batch([...])` دستورات را به ترتیب و در یک تراکنش SQLite اجرا می‌کند؛ شکست یک دستور کل Batch را Rollback می‌کند.
- دستورات کنترل تراکنش دستی مانند `BEGIN` و `COMMIT` از طریق D1 Worker Binding و REST API پذیرفته نمی‌شوند.
- Foreign Key در D1 به‌صورت پیش‌فرض فعال است؛ بنابراین سه دستور `PRAGMA foreign_keys = ON` از Draft یکپارچه حذف شدند.
- Cloudflare استفاده از جدول‌های `STRICT` را توصیه می‌کند؛ D1 در API به‌جای BigInt از Number استفاده می‌کند، بنابراین محدودیت JavaScript safe integer در ستون‌های مالی/حجمی حفظ شده است.
- ترتیب 34 جدول بازبینی شد؛ هیچ Foreign Key به جدول والدِ تعریف‌نشده در ادامه فایل ارجاع نمی‌دهد. جدول `deposit_requests` بعد از `ledger_transactions` منتقل شد.

منابع رسمی:
- https://developers.cloudflare.com/d1/sql-api/sql-statements/
- https://developers.cloudflare.com/d1/worker-api/d1-database/
- https://developers.cloudflare.com/d1/worker-api/
- https://developers.cloudflare.com/d1/sql-api/foreign-keys/

وضعیت: Draft در SQLite آزمون شده است؛ هنوز روی D1 آزمایشی اجرا نشده و Migration قابل استقرار نیست. مرحله بعد، آزمون نصب Schema روی یک D1 آزمایشیِ جدا از Production، سپس آزمون Batch rollback و Triggerهاست.
